const path = require("path");

// The History id a recording file belongs to ("OpenWhispr-<date>-<time>-<id>.webm",
// or a legacy "<id>.webm"), or null when the name carries none.
function transcriptionIdFromAudioFile(file) {
  const basename = path.basename(file, ".webm");
  const id = basename.slice(basename.lastIndexOf("-") + 1);
  return /^\d+$/.test(id) ? Number(id) : null;
}

// "OpenWhispr-...-{id}.webm", or legacy "{id}.webm".
function transcriptionIdFromFile(file) {
  const basename = path.basename(file, ".webm");
  const lastDash = basename.lastIndexOf("-");
  return lastDash !== -1 ? basename.slice(lastDash + 1) : basename;
}

module.exports = { transcriptionIdFromAudioFile, transcriptionIdFromFile };
