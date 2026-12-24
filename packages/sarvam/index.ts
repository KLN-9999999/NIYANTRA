import { chat, type ChatRequest, type ChatResult } from './chat';
import { listen, type ListenRequest, type Microphone } from './listen';
import { Runtime, type Usage } from './runtime';
import { speak, type SpeakRequest } from './speak';
import { perceive, type Perception, type PerceptionRequest } from './vision';

export type { ChatRequest, ChatResult as ChatReply } from './chat';
export type { PerceptionRequest as VisionRequest } from './vision';
export type { Usage } from './runtime';
export type { SpeechEvent } from './listen';

/** Trusted main process only. The caller owns consent and revokes it via signal. */
export class Sarvam {
  readonly #runtime: Runtime;

  constructor(apiKey: string, onUsage?: (usage: Usage) => void) {
    this.#runtime = new Runtime(apiKey, onUsage);
  }

  chat(request: ChatRequest): Promise<ChatResult> {
    return chat(this.#runtime, request);
  }

  perceive(request: PerceptionRequest): Promise<Perception> {
    return perceive(this.#runtime, request);
  }

  listen(request: ListenRequest): Promise<Microphone> {
    return listen(this.#runtime, request);
  }

  speak(request: SpeakRequest): Promise<void> {
    return speak(this.#runtime, request);
  }
}
