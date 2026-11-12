const fs = require("fs");
const path = require("path");
const { getRunnableSpeechModel } = require("../models/registryData.js");

const TRANSDUCER_MODEL_FILES = [
  "encoder.int8.onnx",
  "decoder.int8.onnx",
  "joiner.int8.onnx",
  "tokens.txt",
];

const COHERE_TRANSCRIBE_MODEL_FILES = [
  "encoder.int8.onnx",
  "encoder.int8.onnx.data",
  "decoder.int8.onnx",
  "tokens.txt",
];

function getModelInfo(modelName) {
  return getRunnableSpeechModel("parakeetModels", modelName) ?? undefined;
}

function getModelRuntime(modelName) {
  return getModelInfo(modelName)?.runtime === "online" ? "online" : "offline";
}

function getModelType(modelName) {
  return getModelInfo(modelName)?.modelType === "cohere-transcribe"
    ? "cohere-transcribe"
    : "transducer";
}

function getSherpaModelType(modelName) {
  // NeMo and stateless transducers use different sherpa decoders. Unverified
  // models must retain metadata detection rather than inherit a decoder type.
  return getModelRuntime(modelName) === "offline" &&
    getModelType(modelName) === "transducer" &&
    getModelInfo(modelName)?.sherpaModelType === "nemo_transducer"
    ? "nemo_transducer"
    : null;
}

function getRequiredModelFiles(modelName) {
  return getModelType(modelName) === "cohere-transcribe"
    ? COHERE_TRANSCRIBE_MODEL_FILES
    : TRANSDUCER_MODEL_FILES;
}

// A model is on disk only when every file it needs is a non-empty file: empty
// placeholders (an interrupted download or extraction) would otherwise count as
// downloaded, hide the Download button and fail at the first dictation.
function hasRequiredModelFiles(modelName, modelDir) {
  return getRequiredModelFiles(modelName).every((file) => {
    try {
      const stat = fs.statSync(path.join(modelDir, file));
      return stat.isFile() && stat.size > 0;
    } catch {
      return false;
    }
  });
}

// Both providers route to the parakeet/sherpa-onnx stack; only whisper differs.
function isSherpaLocalProvider(provider) {
  return provider === "nvidia" || provider === "cohere";
}

// Cohere Transcribe has no auto language detection — the WS server is started
// for exactly one language. Maps the app language (e.g. "auto", "zh-CN") to a
// supported code, falling back to English. Self-detecting models get null.
function resolveModelLanguage(modelName, language) {
  if (getModelType(modelName) !== "cohere-transcribe") return null;
  const base =
    typeof language === "string"
      ? language.trim().replace(/_/g, "-").split("-")[0].toLowerCase()
      : "";
  const supported = getModelInfo(modelName)?.supportedLanguages || [];
  if (supported.includes(base)) return base;
  // English when the model offers it, otherwise a language the model can actually run.
  return supported.length === 0 || supported.includes("en") ? "en" : supported[0];
}

module.exports = {
  getModelRuntime,
  getModelType,
  getSherpaModelType,
  getRequiredModelFiles,
  hasRequiredModelFiles,
  isSherpaLocalProvider,
  resolveModelLanguage,
};
