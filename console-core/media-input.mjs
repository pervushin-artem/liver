// Что разрешено открывать ffmpeg и ffprobe. Ставится ПЕРЕД входным файлом.
//
// Формат они определяют по содержимому, а не по имени: «ролик» .mp4, который на деле
// список воспроизведения (ffconcat, HLS), заставил бы их открыть другие файлы или адреса.
// Исполнением (ffmpeg 9.0.2, 01.12.2026): из ffconcat под именем .mp4 кадр собрался из
// соседнего файла. Разрешены только сами ролики и только файл на диске.
export const SAFE_INPUT_ARGS = [
  "-protocol_whitelist", "file",
  "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,gif",
];
// Звук для расшифровки (кружки, m4a и прочее, чего whisper.cpp не читает сам): те же ролики и
// обычные звуковые форматы — ни один из них не список воспроизведения.
export const AUDIO_INPUT_ARGS = [
  "-protocol_whitelist", "file",
  "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,ogg,aac,mp3,wav,flac",
];
