// free signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/ws.ts
export interface RunEvent { type: string; [k: string]: any; }
export function openRunSocket(runId: string, onEvent: (e: RunEvent) => void,
                              onClose?: () => void) {
  return openSocket(`/ws/runs/${runId}`, onEvent, onClose);
}

export function openLiveSocket(sessionId: string, onEvent: (e: RunEvent) => void,
                               onClose?: () => void, onOpen?: () => void) {
  return openSocket(`/ws/live/${sessionId}`, onEvent, onClose, onOpen);
}

// Fix 3（活体断点同步）：resume/step/stop 保持原样（{cmd} 信封）；断点集合改用
// {cmd:"breakpoints", ids} 整包下发，让后端 BreakBridge 在运行中就地更新，而不必等下一次 run。
export type RunCommand = "resume" | "step" | "stop" | { cmd: "breakpoints"; ids: string[] };

function openSocket(path: string, onEvent: (e: RunEvent) => void, onClose?: () => void,
                    onOpen?: () => void) {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}${path}`);
  ws.onopen = () => onOpen?.();
  ws.onmessage = (m) => { try { onEvent(JSON.parse(m.data)); } catch { /* ignore */ } };
  ws.onclose = () => onClose?.();
  return {
    send: (cmd: RunCommand) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify(typeof cmd === "string" ? { cmd } : cmd));
    },
    close: () => ws.close(),
  };
}
