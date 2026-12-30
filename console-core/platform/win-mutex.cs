// Именованные мьютексы Windows в постоянном помощнике (console-core/platform/process-memory.mjs,
// просьбы HOLD, RELEASE, PROBE; имена и смысл — console-core/platform/win-mutex.mjs).
// Собирается одним Add-Type вместе с process-snapshot-win.cs, поэтому без своих using: директивы
// using допустимы только в начале общего текста, а он начинается снимком.
//
// Мьютекс принадлежит потоку, который его взял, и снимается только им: помощник читает просьбы
// и отвечает в одном потоке, так что HOLD и RELEASE идут из одного. Процесс помощника вышел, хоть
// убитым, — ядро отдаёт мьютекс следующему (для него он «брошенный», это свободный).
// Ответ — одна строка «END held|busy|free|released».
public static class LiverMutexes {
  static readonly System.Collections.Generic.Dictionary<string, System.Threading.Mutex> held =
    new System.Collections.Generic.Dictionary<string, System.Threading.Mutex>(System.StringComparer.Ordinal);

  // Взять без ожидания. Занят живым — busy. Чужой с запретом доступа (его создал процесс с правами
  // администратора) — тоже busy: объект есть, значит, у кого-то открыт, и это держатель. Уже наш —
  // busy: мьютекс повторно входим, и второй «held» дал бы двум держателям один замок.
  public static string Hold(string name) {
    if (held.ContainsKey(name)) return "END busy\n";
    System.Threading.Mutex m;
    try { m = new System.Threading.Mutex(false, name); }
    catch (System.UnauthorizedAccessException) { return "END busy\n"; }
    bool owned;
    try { owned = m.WaitOne(0); }
    catch (System.Threading.AbandonedMutexException) { owned = true; }
    if (!owned) { m.Dispose(); return "END busy\n"; }
    held[name] = m;
    return "END held\n";
  }

  public static string Release(string name) {
    System.Threading.Mutex m;
    if (held.TryGetValue(name, out m)) {
      held.Remove(name);
      try { m.ReleaseMutex(); } catch (System.ApplicationException) { /* уже не наш — снимать нечего */ }
      m.Dispose();
    }
    return "END released\n";
  }

  // Держит ли его кто-то другой: как Test-AgentInstanceLockHeld (panel/agent-instance.ps1).
  // Свой — held: мьютекс повторно входим, и проба его «взяла» бы. Нет объекта — free; взялся
  // (в том числе брошенный) — отпустить и free; не взялся или нет доступа — held.
  public static string Probe(string name) {
    if (held.ContainsKey(name)) return "END held\n";
    System.Threading.Mutex m;
    try { if (!System.Threading.Mutex.TryOpenExisting(name, out m)) return "END free\n"; }
    catch (System.UnauthorizedAccessException) { return "END held\n"; }
    try {
      bool got;
      try { got = m.WaitOne(0); }
      catch (System.Threading.AbandonedMutexException) { got = true; }
      if (got) { m.ReleaseMutex(); return "END free\n"; }
      return "END held\n";
    } finally { m.Dispose(); }
  }

  // stdin закрыт — отпустить всё по-хорошему (ядро сняло бы и так, но брошенным: так бывает, если
  // помощника убили).
  public static void ReleaseAll() {
    foreach (var name in new System.Collections.Generic.List<string>(held.Keys)) Release(name);
  }
}
