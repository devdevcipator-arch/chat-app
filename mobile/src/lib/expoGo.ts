import Constants, { ExecutionEnvironment } from "expo-constants";

/**
 * True when the JS bundle is running inside the Expo Go app (dev preview over
 * Wi-Fi). Expo Go ships only Expo's own native modules, so MMKV/Nitro, Agora,
 * Firebase and Notifee are missing there and must be skipped.
 */
export const IS_EXPO_GO = Constants.executionEnvironment === ExecutionEnvironment.StoreClient;
