// Push alerts from the person's own server (opt-in per phone). The server sends generic alerts through Expo's
// push service; this file asks the system for permission, gets the phone's push token and hands it to the server.
// expo-notifications is loaded only when needed: Expo Go on Android has no remote push and complains on import.

import Constants from 'expo-constants';
import { Platform } from 'react-native';

import type { Session } from './api';
import { normalizeServerUrl, responseAllowed } from './server-url';

export type Notifications = typeof import('expo-notifications');

export class PushError extends Error {}

/** The module, or null where remote push cannot work (Expo Go on Android). */
export function notifications(): Notifications | null {
  if (Platform.OS === 'android' && Constants.executionEnvironment === 'storeClient') return null;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('expo-notifications') as Notifications;
}

/** The Expo project this build belongs to; push tokens are issued per project. */
export function pushProjectId(): string | null {
  const extra = Constants.expoConfig?.extra as { eas?: { projectId?: unknown } } | undefined;
  const id = extra?.eas?.projectId ?? Constants.easConfig?.projectId;
  return typeof id === 'string' && id ? id : null;
}

async function call(session: Session, method: 'GET' | 'PUT' | 'DELETE', body?: unknown): Promise<Response> {
  const server = normalizeServerUrl(session.server);
  if (!server.ok) throw new PushError('This server address is not one the app accepts.');
  let response: Response;
  try {
    response = await fetch(`${server.url}/api/v1/push/device`, {
      method,
      headers: { Authorization: `Bearer ${session.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new PushError('Could not reach the server.');
  }
  if (!responseAllowed(response.url)) throw new PushError('The server sent the request somewhere else.');
  if (response.status === 404) throw new PushError('Your server is too old for alerts. Update it first.');
  if (!response.ok) throw new PushError('The server could not change alerts.');
  return response;
}

export async function readPushEnabled(session: Session): Promise<boolean> {
  const body = (await (await call(session, 'GET')).json()) as { enabled?: unknown };
  return body.enabled === true;
}

export async function enablePush(session: Session): Promise<void> {
  const module = notifications();
  if (!module) throw new PushError('Alerts do not work in Expo Go on Android. Use an installed build.');
  const projectId = pushProjectId();
  if (!projectId) throw new PushError('This build has no push project, so it cannot receive alerts.');
  // Android shows the permission question only once a channel exists.
  if (Platform.OS === 'android') {
    await module.setNotificationChannelAsync('attention', { name: 'Agent alerts', importance: module.AndroidImportance.HIGH });
  }
  let permission = await module.getPermissionsAsync();
  if (!permission.granted) permission = await module.requestPermissionsAsync();
  if (!permission.granted) throw new PushError('Notifications are off for this app. Allow them in the phone settings.');
  let token: string;
  try {
    token = (await module.getExpoPushTokenAsync({ projectId })).data;
  } catch {
    throw new PushError('This phone could not get a push token. Try a physical phone with an installed build.');
  }
  await call(session, 'PUT', { token });
}

export async function disablePush(session: Session): Promise<void> {
  await call(session, 'DELETE');
}

/** After signing out: stop this phone receiving, even if the server could not be told. */
export async function forgetPushToken(): Promise<void> {
  try {
    await notifications()?.unregisterForNotificationsAsync();
  } catch {
    // Nothing was registered, or the system refused; the server drops the token with the session.
  }
}

/** Where an alert leads. Only whole positive numbers are believed. */
export function alertTarget(data: unknown): { kind: 'thread' | 'room'; id: string } | null {
  const { threadId, roomId } = (data ?? {}) as { threadId?: unknown; roomId?: unknown };
  const id = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) && value > 0 ? String(value) : null);
  const room = id(roomId);
  if (room) return { kind: 'room', id: room };
  const thread = id(threadId);
  return thread ? { kind: 'thread', id: thread } : null;
}
