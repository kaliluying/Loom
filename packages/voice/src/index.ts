export {
  assertSameOrigin,
  executeSpeechHttp,
  joinProviderUrl,
  type SpeechHttpBody,
  type SpeechHttpCall,
  type SpeechHttpContext,
  type SpeechHttpParse,
  type SpeechHttpResult,
} from "./http.js";
export { VoiceService } from "./voice-service.js";
export {
  builtinSpeechCall,
  openaiAudioCall,
  openaiChatAudioCall,
  runBuiltinSpeech,
  type SpeechEndpoint,
  type SpeechJob,
} from "./adapters.js";
