// Opens the right screen when an alert is tapped, and keeps quiet about the conversation already on screen.

import { usePathname, useRouter } from 'expo-router';
import { useEffect, useRef } from 'react';

import { useAuth } from '@/lib/auth-context';
import { alertTarget, forgetPushToken, notifications } from '@/lib/push';

export function PushHandler({ ready }: { ready: boolean }) {
  const { state } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const path = useRef(pathname);
  useEffect(() => {
    path.current = pathname;
  }, [pathname]);

  const paired = state.status === 'paired';
  const wasPaired = useRef(false);
  useEffect(() => {
    if (wasPaired.current && state.status === 'unpaired') void forgetPushToken();
    wasPaired.current = paired;
  }, [paired, state.status]);

  useEffect(() => {
    const module = ready && paired ? notifications() : null;
    if (!module) return;
    module.setNotificationHandler({
      handleNotification: async (notification) => {
        const target = alertTarget(notification.request.content.data);
        const show = !target || path.current !== `/${target.kind === 'room' ? 'rooms' : 'thread'}/${target.id}`;
        return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: false };
      },
    });
    const open = (data: unknown) => {
      const target = alertTarget(data);
      if (!target) return;
      router.push({ pathname: target.kind === 'room' ? '/rooms/[id]' : '/thread/[id]', params: { id: target.id } });
      module.clearLastNotificationResponse();
    };
    // The tap that started the app arrived before anyone was listening.
    const first = module.getLastNotificationResponse();
    if (first) open(first.notification.request.content.data);
    const subscription = module.addNotificationResponseReceivedListener((response) => open(response.notification.request.content.data));
    return () => subscription.remove();
  }, [ready, paired, router]);

  return null;
}
