const GUARDED = Symbol.for('qa-bot-core.silence-empty-speech');

type GuardedSynthesis = SpeechSynthesis & { [GUARDED]?: true };

/**
 * Keeps empty phrases away from the browser's speech synthesis.
 *
 * react-chatbotify speaks an empty phrase on every click, key press and touch
 * to unlock iOS audio, whether or not audio is enabled, and only stops
 * listening once the phrase ends. Firefox on macOS wakes the audio output for
 * it, which pops on each click. The bot never speaks (audio is disabled in
 * config.ts), so the phrase is dropped here and its `end` event fired in its
 * place, which is what makes react-chatbotify stop listening.
 *
 * Phrases with text pass through, so a host page's own speech still works.
 */
export function silenceEmptySpeech(): void {
  if (typeof window === 'undefined' || !window.speechSynthesis) return;

  const synthesis: GuardedSynthesis = window.speechSynthesis;
  if (synthesis[GUARDED]) return;

  const speak = synthesis.speak.bind(synthesis);
  synthesis.speak = (utterance: SpeechSynthesisUtterance) => {
    if (utterance && !(utterance.text || '').trim()) {
      setTimeout(() => utterance.dispatchEvent(new Event('end')), 0);
      return;
    }
    speak(utterance);
  };
  synthesis[GUARDED] = true;
}
