import Constants from "expo-constants";
import { PermissionsAndroid, Platform } from "react-native";
import { create } from "zustand";
import { IS_EXPO_GO } from "../lib/expoGo";
import { storage } from "../lib/storage";
import { supabase } from "../lib/supabase";

/**
 * Push notifications (FCM) + lock-screen call ringing (Notifee full-screen
 * intent). Native Firebase/Notifee code is compiled in only when the build
 * has a google-services.json (see app.config.ts / react-native.config.js);
 * otherwise this whole module is a no-op and the app is smaller.
 *
 * Backend contract (supabase/migrations/20261119120000_push_tokens_and_prefs.sql):
 *   - rpc    register_push_token(p_token text, p_platform 'android'|'ios'|'web'):
 *            upserts (user_id, token) for me and takes the token away from any
 *            other account that had this device before (security definer)
 *   - table  user_push_tokens, unique (user_id, token); RLS lets me delete my own rows
 *   - column profiles.push_notifications_enabled boolean (I may update my own)
 *   - web POST /api/push/notify sends FCM data messages:
 *       { type: "incoming_call", callId, chatId, callType, callerName, createdAt }
 *       { type: "new_message", messageId, chatId, senderName, title, preview }
 */
export const PUSH_COMPILED_IN = !IS_EXPO_GO && Constants.expoConfig?.extra?.pushEnabled === true;

const PREF_KEY = "push.enabled";
const TOKEN_KEY = "push.token";

export const usePushPref = create<{ enabled: boolean }>(() => ({
  enabled: storage.getBoolean(PREF_KEY) ?? true,
}));

/** What Settings → Push notifications shows, so a silent failure has a visible reason. */
export type PushStatus = { state: "active" | "pending" | "off" | "unavailable" | "error"; detail: string };

function initialStatus(): PushStatus {
  if (IS_EXPO_GO) return { state: "unavailable", detail: "Not available in Expo Go. Install the app build to get push." };
  if (!PUSH_COMPILED_IN) {
    const file = Platform.OS === "ios" ? "GoogleService-Info.plist" : "google-services.json";
    return {
      state: "unavailable",
      detail: `This build has no Firebase config (${file}), so pushes can't arrive while the app is closed.`,
    };
  }
  return { state: "pending", detail: "Registering this device…" };
}

export const usePushStatus = create<PushStatus>(initialStatus);
const setStatus = (state: PushStatus["state"], detail: string) => usePushStatus.setState({ state, detail });

type Messaging = typeof import("@react-native-firebase/messaging");

function messagingModule(): Messaging | null {
  if (!PUSH_COMPILED_IN) return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require("@react-native-firebase/messaging") as Messaging;
  } catch {
    return null;
  }
}

async function requestOsPermission(m: Messaging): Promise<boolean> {
  if (Platform.OS === "android" && Number(Platform.Version) >= 33) {
    const result = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
    if (result !== PermissionsAndroid.RESULTS.GRANTED) return false;
  }
  const status = await m.requestPermission(m.getMessaging(), { alert: true, badge: true, sound: true });
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const notifee = require("@notifee/react-native") as typeof import("@notifee/react-native");
  await notifee.default.requestPermission({ alert: true, badge: true, sound: true });
  return status === m.AuthorizationStatus.AUTHORIZED || status === m.AuthorizationStatus.PROVISIONAL;
}

/**
 * iOS only: FCM can't mint a token until APNs has given the device one, which
 * needs the aps-environment entitlement and an APNs key uploaded to Firebase.
 * Returns why it failed, or null when the APNs token is there.
 */
async function ensureApnsToken(m: Messaging): Promise<string | null> {
  if (Platform.OS !== "ios") return null;
  const messaging = m.getMessaging();
  await m.registerDeviceForRemoteMessages(messaging);
  for (let i = 0; i < 10; i++) {
    if (await m.getAPNSToken(messaging)) return null;
    await new Promise((r) => setTimeout(r, 500));
  }
  return "iOS gave no APNs token. The build needs the Push Notifications capability (aps-environment) and a signing profile that includes it.";
}

/**
 * Registers this device for the signed-in user via the register_push_token
 * RPC. It upserts on (user_id, token) server-side and moves the token off any
 * account that used this device before, which a direct table write can't do
 * under RLS. Best-effort: a failure just means no remote pushes until the next
 * launch / token refresh retries it.
 */
async function saveToken(token: string): Promise<string | null> {
  const platform = Platform.OS === "ios" ? "ios" : Platform.OS === "android" ? "android" : null;
  if (!platform) return "Unsupported platform.";
  try {
    const { error } = await supabase.rpc("register_push_token", { p_token: token, p_platform: platform });
    if (!error) return null;
    console.warn("register_push_token failed", error.message);
    return `The server didn't save this device: ${error.message}`;
  } catch (e) {
    console.warn("register_push_token failed", e);
    return "Couldn't reach the server to save this device; retrying on the next launch.";
  }
}

/**
 * Removes this device's token row. Must run while still signed in: RLS only
 * lets me delete my own rows, so after sign-out the delete would match nothing.
 */
async function deleteToken(token: string) {
  try {
    const { error } = await supabase.from("user_push_tokens").delete().eq("token", token);
    if (error) console.warn("Removing push token failed", error.message);
  } catch (e) {
    console.warn("Removing push token failed", e);
  }
}

async function saveProfileFlag(userId: string, enabled: boolean) {
  await supabase
    .from("profiles")
    .update({ push_notifications_enabled: enabled } as never)
    .eq("id", userId)
    .then(
      () => {},
      () => {},
    );
}

let unsubscribeRefresh: (() => void) | null = null;

async function register() {
  const m = messagingModule();
  if (!m) {
    usePushStatus.setState(initialStatus());
    return;
  }
  setStatus("pending", "Registering this device…");
  try {
    // Channels (Android) and Accept/Decline categories (iOS) exist before any push lands.
    const { ensureCallChannel, ensureIosCategories } = await import("./callNotifications");
    await ensureCallChannel();
    await ensureIosCategories();

    if (!(await requestOsPermission(m))) {
      setStatus("off", "Notifications are blocked for Chat App in system settings. Allow them there to get pushes.");
      return;
    }
    const apnsProblem = await ensureApnsToken(m);
    if (apnsProblem) {
      setStatus("error", apnsProblem);
      return;
    }
    const messaging = m.getMessaging();
    const token = await m.getToken(messaging);
    // FCM rotated the token since last time: drop the stale row first.
    const previous = storage.getString(TOKEN_KEY);
    if (previous && previous !== token) await deleteToken(previous);
    storage.set(TOKEN_KEY, token);
    const saveProblem = await saveToken(token);
    if (saveProblem) setStatus("error", saveProblem);
    else setStatus("active", "Push active (token registered).");

    unsubscribeRefresh?.();
    unsubscribeRefresh = m.onTokenRefresh(messaging, (next) => {
      const old = storage.getString(TOKEN_KEY);
      storage.set(TOKEN_KEY, next);
      void (async () => {
        if (old && old !== next) await deleteToken(old);
        const problem = await saveToken(next);
        if (problem) setStatus("error", problem);
        else setStatus("active", "Push active (token registered).");
      })();
    });
  } catch (e) {
    console.warn("Push registration failed", e);
    const msg = e instanceof Error ? e.message : String(e);
    setStatus("error", `Couldn't register for push: ${msg}`);
  }
}

/** Forgets this device: server row first (needs the session), then the FCM token. */
async function unregister() {
  unsubscribeRefresh?.();
  unsubscribeRefresh = null;
  const token = storage.getString(TOKEN_KEY);
  if (token) await deleteToken(token);
  storage.remove(TOKEN_KEY);
  const m = messagingModule();
  if (m) await m.deleteToken(m.getMessaging()).catch(() => {});
  if (PUSH_COMPILED_IN) setStatus("off", "Push notifications are turned off.");
}

export const Push = {
  async attach(_userId: string) {
    if (PUSH_COMPILED_IN) {
      const { onAppReady } = await import("./callNotifications");
      await onAppReady();
    }
    if (usePushPref.getState().enabled) await register();
    else if (PUSH_COMPILED_IN) setStatus("off", "Push notifications are turned off.");
  },

  /**
   * Called by Auth.signOut *before* the session is cleared, so the token row
   * can still be deleted under RLS (afterwards the delete would match nothing).
   */
  async beforeSignOut() {
    await unregister();
  },

  /** Signed out (or the session ended): stop token refresh and drop the local token. */
  async detach() {
    if (PUSH_COMPILED_IN) {
      const { onAppSignedOut } = await import("./callNotifications");
      onAppSignedOut();
    }
    await unregister();
  },

  async setEnabled(userId: string, enabled: boolean) {
    storage.set(PREF_KEY, enabled);
    usePushPref.setState({ enabled });
    await saveProfileFlag(userId, enabled);
    if (enabled) await register();
    else await unregister();
  },
};
