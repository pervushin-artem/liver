// Какие файлы ответа уходят альбомом (sendMediaGroup).
//
// Telegram собирает в одно сообщение от 2 до 10 фото. Раньше каждая картинка шла
// отдельным сообщением, и агент склеивал серию обложек в коллаж (14.11.2026). Альбомом
// уходят картинки, идущие ПОДРЯД: порядок файлов не меняется, документ между картинками
// разрывает серию. Серия длиннее 10 режется по 10; хвост из одной — одиночное фото.
// Та же разбивка в Telegram-плагине (console-core/plugin-reply-patch.mjs, album v1).

export const ALBUM_MAX = 10;

/** isPhoto[i] — картинка ли i-й файл → Map(индекс начала альбома → число картинок в нём). */
export function albumRuns(isPhoto) {
  const out = new Map();
  let start = -1;
  const flush = (end) => {
    if (start < 0) return;
    for (let k = start; k < end; k += ALBUM_MAX) {
      const size = Math.min(ALBUM_MAX, end - k);
      if (size > 1) out.set(k, size);
    }
    start = -1;
  };
  isPhoto.forEach((photo, i) => {
    if (photo && start < 0) start = i;
    if (!photo) flush(i);
  });
  flush(isPhoto.length);
  return out;
}
