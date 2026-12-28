import { App as CapApp } from '@capacitor/app';
import { inject, type InjectionKey } from 'vue';
import { createConfig, type AppConfig } from '@/config/appConfig';
import { resolveIceServers } from '@/config/iceServers';
import { ChatController } from '@/modules/chat/chatController';
import { ClipboardGuard } from '@/modules/ephemeralLifecycle/clipboardGuard';
import { EphemeralLifecycle } from '@/modules/ephemeralLifecycle/lifecycle';
import { DefaultFileExporter } from '@/modules/fileTransfer/fileExporter';
import { createTempCache } from '@/modules/fileTransfer/tempCache';
import { useTransferStore } from '@/modules/fileTransfer/transferStore';
import { useInviteStore } from '@/modules/invite/inviteStore';
import { SignalingClient, type SignalingTransport } from '@/modules/signaling/signalingClient';
import { SupabaseSignalingClient } from '@/modules/signaling/supabaseSignalingClient';
import { displayName } from '@/stores/displayName';
import { useChatStore } from '@/stores/chat';
import { useLifecycleStore } from '@/stores/lifecycle';
import { useSessionStore } from '@/stores/session';

export interface AppRuntime {
  config: AppConfig;
  controller: ChatController;
  lifecycle: EphemeralLifecycle;
}

export const RUNTIME_KEY: InjectionKey<AppRuntime> = Symbol('runtime');
export const useRuntime = (): AppRuntime => {
  const rt = inject(RUNTIME_KEY);
  if (!rt) throw new Error('runtime not provided');
  return rt;
};

/** Pinia 설치 이후에 호출. 모든 모듈을 조립한다. */
export function createRuntime(overrides: Partial<AppConfig> = {}): AppRuntime {
  const config = createConfig(overrides);
  const lifecycleStore = useLifecycleStore();
  const cache = createTempCache();
  const signaling: SignalingTransport =
    config.supabaseUrl && config.supabaseAnonKey
      ? new SupabaseSignalingClient(config.supabaseUrl, config.supabaseAnonKey, {
          requestTimeoutMs: config.signalingRequestTimeoutMs,
        })
      : new SignalingClient(config.signalingUrl, {
          requestTimeoutMs: config.signalingRequestTimeoutMs,
          connectTimeoutMs: config.signalingConnectTimeoutMs,
        });


  const controller = new ChatController({
    config,
    alias: () => displayName.value.trim() || undefined,
    signaling,
    stores: { session: useSessionStore(), invite: useInviteStore(), chat: useChatStore(), transfer: useTransferStore() },
    cache,
    exporter: new DefaultFileExporter(cache),
    clipboard: new ClipboardGuard(),
    resolveIceServers,
    setMasked: (v) => lifecycleStore.setMasked(v),
  });

  const lifecycle = new EphemeralLifecycle({ app: CapApp, hooks: controller, graceMs: config.graceMs });
  return { config, controller, lifecycle };
}
