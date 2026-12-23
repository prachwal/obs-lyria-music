import type { ChatPort, CommandEnvelope } from '../../core/types.js';

export class MockChatAdapter implements ChatPort {
  public readonly replies: Array<{ channelId: string; message: string }> = [];
  private onCommand?: (envelope: CommandEnvelope) => Promise<void>;

  async start(onCommand: (envelope: CommandEnvelope) => Promise<void>): Promise<void> {
    this.onCommand = onCommand;
  }

  async stop(): Promise<void> {
    this.onCommand = undefined;
  }

  async reply(channelId: string, message: string): Promise<void> {
    this.replies.push({ channelId, message });
  }

  async simulateMessage(envelope: CommandEnvelope): Promise<void> {
    if (!this.onCommand) {
      throw new Error('MockChatAdapter not started');
    }
    await this.onCommand(envelope);
  }
}
