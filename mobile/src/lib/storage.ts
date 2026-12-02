import type { MMKV } from "react-native-mmkv";
import { IS_EXPO_GO } from "./expoGo";

type Store = Pick<MMKV, "getString" | "getBoolean" | "getNumber" | "getAllKeys" | "set" | "remove">;

type Value = string | number | boolean;

/**
 * Expo Go has no MMKV (Nitro) native module. Values live in memory and are
 * mirrored to one JSON file in the app's document directory (expo-file-system
 * ships in Expo Go), so the signed-in session survives closing the app there
 * too. Loaded synchronously, so the first frame still knows who is signed in.
 */
function fileBackedStore(): Store {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { File, Paths } = require("expo-file-system") as typeof import("expo-file-system");
  const file = new File(Paths.document, "chat-app-store.json");
  const map = new Map<string, Value>();
  try {
    if (file.exists) {
      const saved = JSON.parse(file.textSync()) as Record<string, Value>;
      for (const [k, v] of Object.entries(saved)) map.set(k, v);
    }
  } catch {
    // A corrupt file only costs the cache; start empty.
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    timer = null;
    try {
      file.writeSync(JSON.stringify(Object.fromEntries(map)));
    } catch (e) {
      console.warn("Saving local store failed", e);
    }
  };
  // Coalesce bursts of cache writes; the auth session is flushed at once.
  const schedule = (key: string) => {
    if (key.startsWith("sb-")) {
      if (timer) clearTimeout(timer);
      flush();
    } else if (!timer) {
      timer = setTimeout(flush, 300);
    }
  };
  // Don't lose a pending write when the app is backgrounded (and maybe killed).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { AppState } = require("react-native") as typeof import("react-native");
  AppState.addEventListener("change", (state) => {
    if (state !== "active" && timer) {
      clearTimeout(timer);
      flush();
    }
  });

  const typed = <T,>(key: string, type: string) => {
    const v = map.get(key);
    return typeof v === type ? (v as T) : undefined;
  };
  return {
    getString: (key) => typed<string>(key, "string"),
    getBoolean: (key) => typed<boolean>(key, "boolean"),
    getNumber: (key) => typed<number>(key, "number"),
    getAllKeys: () => [...map.keys()],
    set: (key, value) => {
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        map.set(key, value);
        schedule(key);
      }
    },
    remove: (key) => {
      const had = map.delete(key);
      if (had) schedule(key);
      return had;
    },
  };
}

/**
 * Synchronous on-device key/value store. Installed iOS/Android builds always
 * use MMKV (memory-mapped file, persists across launches; reads take
 * microseconds, so screens hydrate on their very first render). Only Expo Go,
 * which lacks MMKV, falls back to the file-backed store above.
 */
function createStore(): Store {
  if (IS_EXPO_GO) return fileBackedStore();
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return (require("react-native-mmkv") as typeof import("react-native-mmkv")).createMMKV({ id: "chat-app" });
  } catch (e) {
    // This module loads before the first screen, so a throw here would kill
    // the app at launch (e.g. an unreadable MMKV file after an update).
    console.warn("MMKV unavailable, using the file-backed store", e);
    return fileBackedStore();
  }
}

export const storage: Store = createStore();

export function readJson<T>(key: string): T | null {
  try {
    const raw = storage.getString(key);
    return raw == null ? null : (JSON.parse(raw) as T);
  } catch {
    return null;
  }
}

export function writeJson(key: string, value: unknown) {
  try {
    storage.set(key, JSON.stringify(value));
  } catch {
    // The cache is an optimisation, never a source of errors.
  }
}

export function removeKey(key: string) {
  try {
    storage.remove(key);
  } catch {}
}

/** Adapter for supabase-js `auth.storage` (persists the session in MMKV). */
export const supabaseStorage = {
  getItem: (key: string) => storage.getString(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => {
    storage.remove(key);
  },
};
