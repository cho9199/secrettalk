import { loadConfig } from './config';
import { createSignalingServer } from './server';

const cfg = loadConfig();
const server = createSignalingServer(cfg);

server.listen().then((port) => {
  // 로그에는 토큰·SDP·사용자 식별 정보를 남기지 않는다.
  console.log(`[signaling] listening on :${port} (invite ttl ${cfg.inviteTtlMs / 60_000} min, in-memory only)`);
});

const shutdown = () => server.close().finally(() => process.exit(0));
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
