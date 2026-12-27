import { defineHandler } from 'void';
import { AppCallError, callApp } from 'void/apps';

type AppSocket = {
  accept(): void;
  send(data: string): void;
  close(code: number): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
};

export const allowApps = ['workshop'];

// Opens a WebSocket on workshop and sends a message, on which workshop calls this route again.
// Answers with how that ended, one hop at a time.
export const GET = defineHandler(async (c) => {
  try {
    const { webSocket } = (await callApp('workshop', '/computers/loop', {
      headers: { upgrade: 'websocket' },
    })) as Response & { webSocket: AppSocket | null };
    if (!webSocket) {
      return c.text('no socket');
    }
    const answer = new Promise<string>((resolve) => {
      webSocket.addEventListener('message', ({ data }) => resolve(String(data)));
    });
    webSocket.accept();
    webSocket.send('"loop"');
    const ended = await answer;
    webSocket.close(1000);
    return c.text(`socket > ${ended}`);
  } catch (error) {
    return c.text(error instanceof AppCallError ? `socket ${error.code}` : String(error));
  }
});
