import { useImperativeHandle, useEffect, useRef, forwardRef } from 'react';
import { useMessages, useChatWindow, usePaths, useTextArea } from "react-chatbotify";
import type { BotControllerHandle } from '../config';

/**
 * Steps where the built-in flow is waiting for a question. `start` is left
 * out: it moves on to qa_loop by itself, and a question sent before it does
 * would run twice.
 */
export const DEFAULT_ASK_PATHS = ['qa_loop', 'reset_notice'];
const ASK_POLL_MS = 50;
// The flow has to rest on a step this long before a question is sent to it.
const ASK_SETTLE_MS = 150;
const ASK_READY_TIMEOUT_MS = 10000;
// How long the flow sits on another flow's step before ask() gives up.
const ASK_OTHER_FLOW_MS = 1500;
// How long a question waits for the reply before it, and for its own to go out.
const ASK_TURN_TIMEOUT_MS = 45000;
// react-chatbotify shows a typed message, then waits about a second before
// running the step. Until the flow takes that turn, the bot counts as busy.
const ASK_TYPED_TURN_MS = 2000;
const ASK_TURN_START_TIMEOUT_MS = 2000;

const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

const waitUntil = async (done: () => boolean, timeoutMs: number) => {
  const deadline = Date.now() + timeoutMs;
  while (!done() && Date.now() < deadline) {
    await wait(ASK_POLL_MS);
  }
  return done();
};

export interface AskStatus {
  /** True while a reply is coming in or a Turnstile challenge is waiting. */
  isBusy: () => boolean;
  /** Questions the flow has taken. */
  turns: number;
  /** Questions whose request went out. */
  sent: number;
}

interface BotControllerProps {
  embedded: boolean;
  /** The flow's turn-taking state, kept current by the Q&A flow. */
  askStatus: React.RefObject<AskStatus>;
  isResetting: () => boolean;
  getSessionId: () => string | null;
  /** Steps where a question may be sent; see QABotProps.askPaths. */
  askPaths?: string[];
  /** Longest question ask() will send, the same limit as typed input. */
  characterLimit: number;
  currentOpen?: boolean;
  enabled: boolean;
  onSetEnabled?: (enabled: boolean) => void;
}

/**
 * BotController Component
 *
 * Handles the integration between react-chatbotify hooks and the imperative API.
 * This component must be rendered inside ChatBotProvider to access the hooks.
 */
const BotController = forwardRef<BotControllerHandle, BotControllerProps>(({
  embedded,
  askStatus,
  isResetting,
  getSessionId,
  askPaths,
  characterLimit,
  currentOpen,
  enabled,
  onSetEnabled
}, ref) => {
  // Get the chatbot hooks (must be inside ChatBotProvider)
  const messages = useMessages();
  const chatWindow = useChatWindow();
  const paths = usePaths();
  const textArea = useTextArea();

  // ask() waits across renders, so it reads the hooks through refs to see
  // their current values and not the ones from the render that created it.
  // Questions from ask(): the queue they wait in, and the ones not yet answered.
  const askQueueRef = useRef<Promise<void>>(Promise.resolve());
  const askedRef = useRef(new Map<string, Promise<boolean>>());
  // Set on unmount, so a queued question is not sent into a bot that is gone.
  const disposedRef = useRef(false);
  useEffect(() => {
    disposedRef.current = false;
    return () => { disposedRef.current = true; };
  }, []);
  // A question the user typed (or an option they clicked) that the flow has
  // not taken yet.
  const typedRef = useRef<{ at: number; turns: number } | null>(null);
  useEffect(() => {
    const onSubmit = () => {
      typedRef.current = { at: Date.now(), turns: askStatus.current?.turns ?? 0 };
    };
    window.addEventListener('rcb-user-submit-text', onSubmit);
    return () => window.removeEventListener('rcb-user-submit-text', onSubmit);
  }, [askStatus]);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const chatWindowRef = useRef(chatWindow);
  chatWindowRef.current = chatWindow;
  const pathsRef = useRef(paths);
  pathsRef.current = paths;
  const textAreaRef = useRef(textArea);
  textAreaRef.current = textArea;

  const lastOpenRef = useRef<boolean>(false); // Default matches defaultOpen: false
  const fromEventRef = useRef(false);

  // Sync open state with chat window when it changes (but not when change came from event)
  useEffect(() => {
    if (!embedded && chatWindow && chatWindow.toggleChatWindow) {
      if (lastOpenRef.current !== currentOpen && !fromEventRef.current) {
        // Use a small delay to ensure chatWindow is fully initialized
        setTimeout(() => {
          if (chatWindow && chatWindow.toggleChatWindow) {
            chatWindow.toggleChatWindow(currentOpen);
          }
        }, 0);
        lastOpenRef.current = currentOpen ?? false;
      }
      fromEventRef.current = false;
    }
  }, [currentOpen, embedded, chatWindow]);

  // Expose a method to mark that the next state change came from user interaction
  useEffect(() => {
    const markAsUserInteraction = () => {
      fromEventRef.current = true;
    };

    // Listen for user interactions with the chat window
    window.addEventListener('rcb-toggle-chat-window', markAsUserInteraction);
    return () => window.removeEventListener('rcb-toggle-chat-window', markAsUserInteraction);
  });


  useImperativeHandle(ref, () => ({
    // An imperative method to add a message to bot
    addMessage: (message: string) => {
      if (messages && messages.injectMessage) {
        messages.injectMessage(message);
      }
    },
    openChat: () => {
      if (!embedded && chatWindow && chatWindow.toggleChatWindow) {
        chatWindow.toggleChatWindow(true);
      }
    },
    closeChat: () => {
      if (!embedded && chatWindow && chatWindow.toggleChatWindow) {
        chatWindow.toggleChatWindow(false);
      }
    },
    toggleChat: () => {
      if (!embedded && chatWindow && chatWindow.toggleChatWindow) {
        chatWindow.toggleChatWindow();
      }
    },
    setBotEnabled: (enabled: boolean) => {
      if (onSetEnabled) {
        onSetEnabled(enabled);
      }
    },
    // Asks a question as the user. It runs the qa_loop step as a typed
    // question would, so the question limit and the Turnstile check apply.
    ask: (question: string): Promise<boolean> => {
      const text = (question ?? '').trim().slice(0, characterLimit);
      if (!text) return Promise.resolve(false);
      // A double submit asks once, and both callers get the one result. A
      // new conversation is a new question.
      const key = `${getSessionId() ?? ''}\n${text}`;
      const pending = askedRef.current.get(key);
      if (pending) return pending;

      if (!embedded) chatWindowRef.current?.toggleChatWindow?.(true);

      const status = () => askStatus.current!;
      const gone = () => disposedRef.current;
      const busy = () => {
        const typed = typedRef.current;
        if (typed && status().turns === typed.turns && Date.now() - typed.at < ASK_TYPED_TURN_MS) return true;
        return status().isBusy();
      };
      const paths = askPaths ?? DEFAULT_ASK_PATHS;
      const inputReady = () => pathsRef.current.getCurrPath() !== null
        && !textAreaRef.current.textAreaDisabled && !isResetting();

      const run = async (): Promise<boolean> => {
        // One question at a time: the flow reads the newest user message as
        // its input, so a second one sent mid-reply would replace the first.
        await waitUntil(() => gone() || !busy(), ASK_TURN_TIMEOUT_MS);
        if (gone() || busy()) return false;

        // Wait for the flow to rest on a step that takes input. A step that
        // is passing through (the welcome, a reset) is not one.
        const deadline = Date.now() + ASK_READY_TIMEOUT_MS;
        let path: string | null = null;
        let restingSince = 0;
        let rawPath: string | null = null;
        let rawSince = 0;
        while (Date.now() < deadline && !gone()) {
          const current = inputReady() ? pathsRef.current.getCurrPath() : null;
          if (current === null || current !== path) {
            path = current;
            restingSince = Date.now();
          } else if (paths.includes(current) && Date.now() - restingSince >= ASK_SETTLE_MS) {
            break;
          }
          // Another flow's step (a ticket form, say) is not going to become
          // a question step; stop waiting. The start step always moves on.
          // A question step with its input disabled gets the full wait: the
          // answer before this one may still be streaming in.
          const raw = pathsRef.current.getCurrPath();
          if (raw !== rawPath) {
            rawPath = raw;
            rawSince = Date.now();
          } else if (raw !== null && raw !== 'start' && !paths.includes(raw)
            && Date.now() - rawSince >= ASK_OTHER_FLOW_MS) {
            break;
          }
          await wait(ASK_POLL_MS);
        }
        if (gone() || path === null || busy()) return false;

        // Mid-way through another flow (a ticket form, say) the text would be
        // taken as that step's answer. Leave it in the input for the user.
        if (!paths.includes(path)) {
          await textAreaRef.current.setTextAreaValue(text);
          textAreaRef.current.focusTextArea();
          return false;
        }

        if (Date.now() - restingSince < ASK_SETTLE_MS) return false;

        // The same route a preview card's buttons take: shown as the user's
        // message, which react-chatbotify reads as the step's input.
        const { turns, sent } = status();
        await messagesRef.current.injectMessage(text, 'USER');
        // goToPath resolves when the reply is in; the waits below bound it.
        void Promise.resolve(pathsRef.current.goToPath('qa_loop')).catch(() => undefined);
        if (!(await waitUntil(() => status().turns > turns, ASK_TURN_START_TIMEOUT_MS))) return false;
        // True once the request is out; false if the turn ended without one
        // (the flow asked the user to sign in, say).
        await waitUntil(() => status().sent > sent || !status().isBusy(), ASK_TURN_TIMEOUT_MS);
        return status().sent > sent;
      };

      const result = askQueueRef.current.then(run, run);
      askedRef.current.set(key, result);
      askQueueRef.current = result.then(() => undefined, () => undefined);
      const forget = () => {
        void waitUntil(() => gone() || !status().isBusy(), ASK_TURN_TIMEOUT_MS).then(() => askedRef.current.delete(key));
      };
      result.then(forget, forget);
      return result;
    }
  }), [messages, chatWindow, embedded, onSetEnabled, characterLimit, askStatus, isResetting, getSessionId, askPaths]);
  return null;
});

BotController.displayName = 'BotController';

export default BotController;