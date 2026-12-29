# Управление компьютером на Windows для claude-router/computer.mjs: снимок экрана, мышь,
# клавиатура. Один процесс на сессию: команды — строками JSON на stdin, ответы — строками
# JSON на stdout. Сам ничего не решает: что и когда делать, решает computer.mjs, а
# разрешено ли вообще — роутер (только личка владельца).
#
# Пока агент работает (с первого действия до computer_done или 30 секунд без действий):
# - вверху основного экрана плашка «Компьютером управляет агент · Ctrl+Esc — забрать
#   управление» поверх синего свечения по краям всех мониторов; курсор — большая
#   стрелка с подписью «Агент». Надписи — на языке панели (LIVER_COMPUTER_UI от computer.mjs);
# - мышь и клавиатура человека не действуют (перехват ввода): за компьютером один хозяин.
#   Срабатывает только Ctrl+Esc — управление сразу у человека, и агент закрыт до нового
#   сообщения владельца (это решает роутер). Ctrl+Alt+Del Windows не даёт перехватить.
# Плашка, свечение и курсор на снимки экрана не попадают; клики проходят сквозь них.
# Процесс завершился — перехват ввода снимает сама Windows, курсор возвращается при
# выходе, а после аварии — при следующем запуске помощника.
#
# Зажатые агентом клавиши и кнопки (computer_hold) держатся между командами и отпускаются
# при computer_done, через 30 секунд без действий, по Ctrl+Esc человека и при выходе
# процесса (конец stdin). Каждый ответ сообщает, что зажато: если процесс убит, новый
# отпускает то же (unstick).
#
# Координаты — физические пиксели общего рабочего стола (процесс понимает масштаб, иначе
# при 125–150 % Windows подсовывает «логические» и клик промахивается). Текст приходит в
# base64 (UTF-8): кириллица не зависит от кодировки консоли.

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

Add-Type -Language CSharp -ReferencedAssemblies System.Drawing, System.Windows.Forms -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

public class LiverOverlayForm : Form {
  public bool Layered;
  protected override CreateParams CreateParams {
    get {
      CreateParams cp = base.CreateParams;
      // Окно-инструмент поверх всех, фокус не берёт, клики проходят насквозь.
      cp.ExStyle |= 0x80 | 0x8 | 0x08000000 | 0x20 | 0x80000;
      return cp;
    }
  }
  protected override bool ShowWithoutActivation { get { return true; } }
}

public static class LiverOverlay {
  [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr h, uint a);
  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, HookProc proc, IntPtr mod, uint thread);
  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr w, IntPtr l);
  [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string name);
  [DllImport("user32.dll")] static extern bool SetSystemCursor(IntPtr cursor, uint id);
  [DllImport("user32.dll")] static extern IntPtr CopyIcon(IntPtr icon);
  [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr icon);
  [DllImport("user32.dll")] static extern bool GetIconInfo(IntPtr icon, out ICONINFO info);
  [DllImport("user32.dll")] static extern IntPtr CreateIconIndirect(ref ICONINFO info);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
  [DllImport("user32.dll")] static extern bool SystemParametersInfo(uint action, uint param, IntPtr pv, uint flags);
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr hwnd);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
  [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr dst, ref PT pos, ref SZ size, IntPtr src, ref PT srcPos, int key, ref BLEND blend, int flags);

  [StructLayout(LayoutKind.Sequential)] struct ICONINFO { public bool fIcon; public int xHotspot; public int yHotspot; public IntPtr hbmMask; public IntPtr hbmColor; }
  [StructLayout(LayoutKind.Sequential)] struct PT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] struct SZ { public int W; public int H; }
  [StructLayout(LayoutKind.Sequential, Pack = 1)] struct BLEND { public byte Op; public byte Flags; public byte Alpha; public byte Format; }
  [StructLayout(LayoutKind.Sequential)] struct KBD { public uint vk; public uint scan; public uint flags; public uint time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct MSE { public PT pt; public uint data; public uint flags; public uint time; public IntPtr extra; }
  delegate IntPtr HookProc(int code, IntPtr w, IntPtr l);

  static readonly Color Blue = Color.FromArgb(37, 99, 235);
  static readonly Color Green = Color.FromArgb(22, 163, 74);
  static readonly Color Cyan = Color.FromArgb(14, 165, 233);
  static readonly Color Violet = Color.FromArgb(124, 58, 237);
  // Надписи владельцу — на языке панели; задаёт computer-win.ps1 из LIVER_COMPUTER_UI.
  public static string TextAgent = "Agent", TextBanner = "An agent is controlling the computer", TextHint = "Ctrl+Esc to take back control", TextTaken = "You're in control. The agent will wait for your next request";
  public const int IdleSeconds = 30;
  // Курсоры, которые подменяются на время работы: стрелка, ввод текста, ссылка, ожидание, «занят».
  static readonly uint[] CursorIds = { 32512, 32513, 32649, 32650, 32514, 32515 };

  static LiverOverlayForm banner;
  static LiverOverlayForm[] glows = new LiverOverlayForm[0];
  static IntPtr keyHook = IntPtr.Zero, mouseHook = IntPtr.Zero;
  static HookProc keyProc, mouseProc;
  static bool ctrlDown;
  static bool active;
  static DateTime lastAction = DateTime.MinValue, hideAt = DateTime.MaxValue;
  static volatile bool ready;
  // Человек нажал Ctrl+Esc. Сбрасывает только команда resume (новое сообщение владельца).
  public static volatile bool StopRequested;

  public static void RestoreCursors() { SystemParametersInfo(0x57, 0, IntPtr.Zero, 0); }

  public static void Start() {
    Thread t = new Thread(Run);
    t.IsBackground = true;
    t.SetApartmentState(ApartmentState.STA);
    t.Start();
    while (!ready) Thread.Sleep(10);
  }

  static void Run() {
    banner = new LiverOverlayForm();
    banner.FormBorderStyle = FormBorderStyle.None;
    banner.ShowInTaskbar = false;
    banner.TopMost = true;
    banner.StartPosition = FormStartPosition.Manual;
    banner.HandleCreated += delegate { try { SetWindowDisplayAffinity(banner.Handle, 0x11); } catch { } };
    IntPtr unused = banner.Handle;
    keyProc = KeyHook;
    mouseProc = MouseHook;
    System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
    timer.Interval = 500;
    timer.Tick += delegate {
      if (active && (DateTime.UtcNow - lastAction).TotalSeconds > IdleSeconds) Deactivate();
      if (!active && banner.Visible && DateTime.UtcNow > hideAt) banner.Hide();
    };
    timer.Start();
    ready = true;
    Application.Run();
  }

  static void Ui(MethodInvoker action) { banner.Invoke(action); }

  // Перед каждым действием агента: включить (если выключено) и продлить.
  public static void Activate() {
    Ui(delegate {
      lastAction = DateTime.UtcNow;
      if (active) return;
      active = true;
      // Сначала свечение, потом плашка: окно, показанное позже, — выше, и надпись не тонет в свечении.
      ShowGlows();
      ShowBanner(TextBanner, TextHint, Blue);
      SetBigCursor();
      IntPtr mod = GetModuleHandle(Process.GetCurrentProcess().MainModule.ModuleName);
      ctrlDown = false;
      keyHook = SetWindowsHookEx(13, keyProc, mod, 0);
      mouseHook = SetWindowsHookEx(14, mouseProc, mod, 0);
    });
  }

  // Агент закончил (computer_done) или процесс выходит.
  public static void Release() { Ui(delegate { Deactivate(); banner.Hide(); }); }

  static void Deactivate() {
    // Зажатое агентом (computer_hold) — отпустить первым делом: при computer_done, через 30 с
    // без действий, когда человек забрал управление и когда процесс выходит.
    LiverDesk.ReleaseHeld();
    if (keyHook != IntPtr.Zero) { UnhookWindowsHookEx(keyHook); keyHook = IntPtr.Zero; }
    if (mouseHook != IntPtr.Zero) { UnhookWindowsHookEx(mouseHook); mouseHook = IntPtr.Zero; }
    if (active) RestoreCursors();
    active = false;
    foreach (LiverOverlayForm g in glows) g.Hide();
    banner.Hide();
  }

  static void OwnerTookOver() {
    StopRequested = true;
    // Сразу сказать computer.mjs, не дожидаясь следующей команды агента: аренда — владельцу,
    // скрипты агента — на паузу (claude-router/computer.mjs, processDriver → onEvent).
    // Console.Out синхронизирован: строка не смешается с ответом основного потока.
    try { Console.Out.WriteLine("{\"event\":\"STOPPED\"}"); Console.Out.Flush(); } catch { }
    Deactivate();
    ShowBanner(TextTaken, "", Green);
    hideAt = DateTime.UtcNow.AddSeconds(5);
  }

  static float Scale() {
    try { using (Graphics g = Graphics.FromHwnd(IntPtr.Zero)) return Math.Max(1f, g.DpiX / 96f); } catch { return 1f; }
  }

  static void ShowBanner(string text, string hint, Color dot) {
    Rectangle area = Screen.PrimaryScreen.Bounds;
    using (Bitmap art = BannerArt(text, hint, dot, Scale())) {
      int x = area.X + (area.Width - art.Width) / 2, y = area.Y + (int)(6 * Scale());
      banner.SetBounds(x, y, art.Width, art.Height);
      hideAt = DateTime.MaxValue;
      if (!banner.Visible) banner.Show();
      PaintLayered(banner, art, x, y);
    }
    // Поверх всех окон «поверх всех», в том числе свечения.
    SetWindowPos(banner.Handle, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);
  }

  static GraphicsPath RoundRect(RectangleF r, float rad) {
    GraphicsPath p = new GraphicsPath();
    float d = rad * 2;
    p.AddArc(r.X, r.Y, d, d, 180, 90); p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
    p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90); p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
    p.CloseFigure();
    return p;
  }

  static void SoftShadow(Graphics g, GraphicsPath path, float dx, float dy, int layers, int alpha, float width) {
    using (GraphicsPath sh = (GraphicsPath)path.Clone()) {
      using (Matrix m = new Matrix()) { m.Translate(dx, dy); sh.Transform(m); }
      for (int i = layers; i >= 1; i--) using (Pen pen = new Pen(Color.FromArgb(Math.Max(1, alpha / layers), 0, 0, 0), i * width)) { pen.LineJoin = LineJoin.Round; g.DrawPath(pen, sh); }
    }
  }

  // Плашка: тёмная «таблетка» с цветной точкой, белым текстом и серой подсказкой. Тёмная, а не
  // синяя: на синем свечении синяя плашка с белым текстом почти не читалась (03.12.2026).
  public static Bitmap BannerArt(string text, string hint, Color dot, float k) {
    using (Font main = new Font("Segoe UI Semibold", 13f * k, FontStyle.Regular, GraphicsUnit.Point))
    using (Font small = new Font("Segoe UI", 11.5f * k, FontStyle.Regular, GraphicsUnit.Point)) {
      SizeF ms, hs = SizeF.Empty;
      using (Bitmap probe = new Bitmap(1, 1)) using (Graphics pg = Graphics.FromImage(probe)) {
        pg.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
        ms = pg.MeasureString(text, main);
        if (!string.IsNullOrEmpty(hint)) hs = pg.MeasureString(hint, small);
      }
      float pad = 14 * k, h = 46 * k, dotD = 10 * k, gap = 12 * k, sep = string.IsNullOrEmpty(hint) ? 0 : 22 * k;
      float w = 22 * k + dotD + gap + ms.Width + sep + hs.Width + 20 * k;
      Bitmap bmp = new Bitmap((int)Math.Ceiling(w + 2 * pad), (int)Math.Ceiling(h + 2 * pad), PixelFormat.Format32bppArgb);
      using (Graphics g = Graphics.FromImage(bmp)) {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
        RectangleF r = new RectangleF(pad, pad * 0.6f, w, h);
        using (GraphicsPath pill = RoundRect(r, h / 2)) {
          SoftShadow(g, pill, 0, 3 * k, 8, 110, 1.6f * k);
          using (Brush b = new SolidBrush(Color.FromArgb(238, 15, 23, 42))) g.FillPath(b, pill);
          using (Pen p = new Pen(Color.FromArgb(70, 255, 255, 255), 1f * k)) g.DrawPath(p, pill);
        }
        float x = r.X + 22 * k, cy = r.Y + h / 2;
        RectangleF dr = new RectangleF(x, cy - dotD / 2, dotD, dotD);
        using (Brush halo = new SolidBrush(Color.FromArgb(70, dot))) g.FillEllipse(halo, dr.X - 4 * k, dr.Y - 4 * k, dr.Width + 8 * k, dr.Height + 8 * k);
        using (Brush b = new SolidBrush(dot)) g.FillEllipse(b, dr);
        x += dotD + gap;
        g.DrawString(text, main, Brushes.White, x, cy - ms.Height / 2);
        if (!string.IsNullOrEmpty(hint)) {
          x += ms.Width + sep / 2;
          using (Brush b = new SolidBrush(Color.FromArgb(90, 255, 255, 255))) g.FillEllipse(b, x - 2 * k, cy - 2 * k, 4 * k, 4 * k);
          x += sep / 2;
          using (Brush b = new SolidBrush(Color.FromArgb(203, 213, 225))) g.DrawString(hint, small, b, x, cy - hs.Height / 2);
        }
      }
      return bmp;
    }
  }

  // Курсор агента: стрелка с градиентом и мягкой тенью, рядом подпись «Агент» белым с
  // рассеянной тенью (выбор владельца 03.12.2026). Острие — горячая точка.
  public static Bitmap CursorArt(string label, float k, out int hx, out int hy) {
    float s = 1.45f * k;
    float ox = 6 * k, oy = 6 * k;
    hx = (int)ox; hy = (int)oy;
    using (Font f = new Font("Segoe UI", 11f * k, FontStyle.Bold, GraphicsUnit.Point)) {
      SizeF ls;
      using (Bitmap probe = new Bitmap(1, 1)) using (Graphics pg = Graphics.FromImage(probe)) ls = pg.MeasureString(label ?? "", f);
      float lx = ox + 25 * s, ly = oy + 30 * s;
      int bw = (int)Math.Ceiling(Math.Max(ox + 30 * s, lx + ls.Width + 10 * k)), bh = (int)Math.Ceiling(Math.Max(oy + 40 * s, ly + ls.Height + 8 * k));
      Bitmap bmp = new Bitmap(bw, bh, PixelFormat.Format32bppArgb);
      using (Graphics g = Graphics.FromImage(bmp)) {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
        PointF[] p = { new PointF(0, 0), new PointF(0, 30), new PointF(8, 23), new PointF(13.5f, 34), new PointF(18.5f, 31.5f), new PointF(13, 21), new PointF(23, 21) };
        for (int i = 0; i < p.Length; i++) p[i] = new PointF(ox + p[i].X * s, oy + p[i].Y * s);
        using (GraphicsPath a = new GraphicsPath()) {
          a.AddPolygon(p);
          SoftShadow(g, a, 2.5f * k, 3.5f * k, 5, 120, 2.2f * k);
          using (Pen white = new Pen(Color.White, 5f * k)) { white.LineJoin = LineJoin.Round; g.DrawPath(white, a); }
          using (LinearGradientBrush br = new LinearGradientBrush(new PointF(ox, oy), new PointF(ox + 34 * k, oy + 49 * k), Cyan, Violet)) g.FillPath(br, a);
        }
        if (!string.IsNullOrEmpty(label)) {
          using (GraphicsPath tp = new GraphicsPath()) {
            tp.AddString(label, f.FontFamily, (int)FontStyle.Bold, 15f * k, new PointF(lx, ly), StringFormat.GenericDefault);
            SoftShadow(g, tp, 0.8f * k, 1.6f * k, 9, 126, 1.6f * k);
            g.FillPath(Brushes.White, tp);
          }
        }
      }
      return bmp;
    }
  }

  // Ввод человека (не от агента) не доходит до программ; Ctrl+Esc — забрать управление.
  // Ввод агента помечен Windows как вставленный (флаг 0x10 у клавиш, 0x1 у мыши) и проходит,
  // в том числе зажатые клавиши и кнопки; Ctrl агента не считается: забрать управление
  // можно только настоящими Ctrl+Esc человека, и это сразу отпускает зажатое агентом.
  static IntPtr KeyHook(int code, IntPtr w, IntPtr l) {
    if (code >= 0) {
      KBD k = (KBD)Marshal.PtrToStructure(l, typeof(KBD));
      if ((k.flags & 0x10) == 0) {
        int msg = w.ToInt32();
        bool down = msg == 0x100 || msg == 0x104, up = msg == 0x101 || msg == 0x105;
        if (k.vk == 0x11 || k.vk == 0xA2 || k.vk == 0xA3) { if (down) ctrlDown = true; if (up) ctrlDown = false; }
        if (down && k.vk == 0x1B && ctrlDown) banner.BeginInvoke((MethodInvoker)OwnerTookOver);
        return (IntPtr)1;
      }
    }
    return CallNextHookEx(keyHook, code, w, l);
  }

  static IntPtr MouseHook(int code, IntPtr w, IntPtr l) {
    if (code >= 0) {
      MSE m = (MSE)Marshal.PtrToStructure(l, typeof(MSE));
      if ((m.flags & 0x1) == 0) return (IntPtr)1;
    }
    return CallNextHookEx(mouseHook, code, w, l);
  }

  // Курсор агента (CursorArt): видно издалека, что мышью водит агент.
  static void SetBigCursor() {
    try {
      IntPtr cursor;
      int hx, hy;
      using (Bitmap bmp = CursorArt(TextAgent, Scale(), out hx, out hy)) {
        IntPtr icon = bmp.GetHicon();
        ICONINFO info;
        GetIconInfo(icon, out info);
        info.fIcon = false;
        info.xHotspot = hx;
        info.yHotspot = hy;
        cursor = CreateIconIndirect(ref info);
        DeleteObject(info.hbmMask);
        DeleteObject(info.hbmColor);
        DestroyIcon(icon);
      }
      foreach (uint id in CursorIds) SetSystemCursor(CopyIcon(cursor), id);
      DestroyIcon(cursor);
    } catch { RestoreCursors(); }
  }

  // Синее свечение по краям каждого монитора (окно с прозрачностью по пикселям).
  static void ShowGlows() {
    Screen[] screens = Screen.AllScreens;
    if (glows.Length != screens.Length) {
      foreach (LiverOverlayForm g in glows) g.Dispose();
      glows = new LiverOverlayForm[screens.Length];
      for (int i = 0; i < screens.Length; i++) {
        LiverOverlayForm f = new LiverOverlayForm();
        f.FormBorderStyle = FormBorderStyle.None;
        f.ShowInTaskbar = false;
        f.TopMost = true;
        f.StartPosition = FormStartPosition.Manual;
        f.HandleCreated += delegate(object s, EventArgs e) { try { SetWindowDisplayAffinity(((Form)s).Handle, 0x11); } catch { } };
        glows[i] = f;
      }
    }
    for (int i = 0; i < screens.Length; i++) {
      Rectangle b = screens[i].Bounds;
      glows[i].SetBounds(b.X, b.Y, b.Width, b.Height);
      if (!glows[i].Visible) glows[i].Show();
      PaintGlow(glows[i], b);
    }
  }

  static void PaintGlow(Form form, Rectangle b) {
    int band = Math.Max(40, Math.Min(b.Width, b.Height) / 12);
    using (Bitmap bmp = new Bitmap(b.Width, b.Height, PixelFormat.Format32bppArgb)) {
      Glow(bmp, band);
      PaintLayered(form, bmp, b.X, b.Y);
    }
  }

  // Геометрия — как computer-frame.mjs: полосы без перекрытия, глубина от скруглённого внутреннего края, и
  // углы не плотнее края; плотность линейная: 150 у края → 0 к band.
  static void Glow(Bitmap bmp, int band) {
    int w = bmp.Width, h = bmp.Height, top = Math.Min(band, h / 2), bottom = Math.Min(band, h - top);
    int left = Math.Min(band, w / 2), right = Math.Min(band, w - left), rgb = Blue.ToArgb() & 0xFFFFFF;
    Rectangle[] strips = { new Rectangle(0, 0, w, top), new Rectangle(0, h - bottom, w, bottom), new Rectangle(0, top, left, h - top - bottom), new Rectangle(w - right, top, right, h - top - bottom) };
    foreach (Rectangle s in strips) {
      if (s.Width <= 0 || s.Height <= 0) continue;
      int[] px = new int[s.Width * s.Height];
      for (int j = 0; j < s.Height; j++) for (int i = 0; i < s.Width; i++) {
        int x = s.X + i, y = s.Y + j, dx = Math.Max(0, Math.Max(band - x, x - (w - 1 - band))), dy = Math.Max(0, Math.Max(band - y, y - (h - 1 - band)));
        int a = Math.Max(0, (int)Math.Round(150.0 * (band - Math.Max(0, band - Math.Sqrt(dx * dx + dy * dy)) - 0.5) / band));
        px[j * s.Width + i] = (a << 24) | rgb;
      }
      BitmapData data = bmp.LockBits(s, ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
      try { for (int j = 0; j < s.Height; j++) Marshal.Copy(px, j * s.Width, data.Scan0 + j * data.Stride, s.Width); } finally { bmp.UnlockBits(data); }
    }
  }

  // Окно с прозрачностью по пикселям: картинка как есть, с краями и тенью.
  static void PaintLayered(Form form, Bitmap bmp, int x, int y) {
    {
      IntPtr screenDc = GetDC(IntPtr.Zero);
      IntPtr memDc = CreateCompatibleDC(screenDc);
      IntPtr hbmp = bmp.GetHbitmap(Color.FromArgb(0));
      IntPtr old = SelectObject(memDc, hbmp);
      PT pos = new PT(); pos.X = x; pos.Y = y;
      SZ size = new SZ(); size.W = bmp.Width; size.H = bmp.Height;
      PT src = new PT();
      BLEND blend = new BLEND(); blend.Alpha = 255; blend.Format = 1;
      UpdateLayeredWindow(form.Handle, screenDc, ref pos, ref size, memDc, ref src, 0, ref blend, 2);
      SelectObject(memDc, old);
      DeleteObject(hbmp);
      DeleteDC(memDc);
      ReleaseDC(IntPtr.Zero, screenDc);
    }
  }
}

public class LiverWindow { public string Id; public string Title; public string App; public int X; public int Y; public int W; public int H; }
// Окно в фокусе: Level — уровень целостности его процесса (-1 — не узнать), Denied — Windows не
// дала открыть процесс или его токен (так бывает у процессов с правами выше наших).
public class LiverForeground { public string Title; public string App; public int Pid; public int Level; public bool Denied; }

public static class LiverDesk {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int v, int size);
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L; public int T; public int R; public int B; }

  // Видимые окна верхнего уровня с заголовком, сверху вниз по порядку на экране. Границы —
  // настоящие (DWM, без невидимой рамки), в физических пикселях общего рабочего стола.
  public static LiverWindow[] ListWindows(int max) {
    var list = new System.Collections.Generic.List<LiverWindow>();
    int self = Process.GetCurrentProcess().Id;
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      if (list.Count >= max || !IsWindowVisible(h) || IsIconic(h)) return true;
      if ((GetWindowLong(h, -20) & 0x80) != 0) return true; // окно-инструмент
      int cloaked; if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true; // спрятано (другой рабочий стол, UWP)
      var sb = new System.Text.StringBuilder(512);
      if (GetWindowText(h, sb, sb.Capacity) == 0) return true;
      RECT r; if (DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(RECT))) != 0) return true;
      if (r.R - r.L < 50 || r.B - r.T < 30) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid == self) return true;
      string app = "";
      try { app = Process.GetProcessById((int)pid).ProcessName; } catch { }
      list.Add(new LiverWindow { Id = h.ToInt64().ToString(), Title = sb.ToString(), App = app, X = r.L, Y = r.T, W = r.R - r.L, H = r.B - r.T });
      return true;
    }, IntPtr.Zero);
    return list.ToArray();
  }

  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }

  [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
  [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr h);

  const uint MOUSE = 0, KEYBOARD = 1;
  const uint KEYUP = 0x0002, UNICODE = 0x0004, EXTENDED = 0x0001;
  const uint WHEEL = 0x0800;
  // Относительный сдвиг: MOVE без ABSOLUTE (0x8000) — игры читают именно такое движение.
  const uint MOVE = 0x0001;

  public static void Init() { SetProcessDPIAware(); }

  // Экран заблокирован или открыт защищённый рабочий стол (вход, UAC) — ввод туда не дойдёт.
  public static bool DesktopAvailable() {
    IntPtr h = OpenInputDesktop(0, false, 0x0100);
    if (h == IntPtr.Zero) return false;
    CloseDesktop(h);
    return true;
  }

  public static POINT Cursor() { POINT p; GetCursorPos(out p); return p; }

  // Ввод агента (SendInput, SetCursorPos) Windows не пропускает к окну с уровнем целостности
  // выше нашего (UIPI: «Диспетчер задач», окно «от имени администратора») — и не всегда говорит
  // об этом ошибкой. Здесь только факты: уровень свой и окна в фокусе; дойдёт ли ввод, решает
  // computer.mjs. Уровень — последний RID метки токена: 0x2000 обычный, 0x3000 администратор,
  // 0x4000 система.
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int cls, IntPtr info, int len, out int needed);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthority(IntPtr sid, uint n);
  const int ERROR_ACCESS_DENIED = 5;
  const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000, TOKEN_QUERY = 0x0008;
  const int TOKEN_INTEGRITY_LEVEL = 25;

  static int TokenLevel(IntPtr process, out bool denied) {
    denied = false;
    IntPtr token;
    if (!OpenProcessToken(process, TOKEN_QUERY, out token)) { denied = Marshal.GetLastWin32Error() == ERROR_ACCESS_DENIED; return -1; }
    try {
      int needed;
      GetTokenInformation(token, TOKEN_INTEGRITY_LEVEL, IntPtr.Zero, 0, out needed);
      if (needed <= 0) return -1;
      IntPtr buf = Marshal.AllocHGlobal(needed);
      try {
        if (!GetTokenInformation(token, TOKEN_INTEGRITY_LEVEL, buf, needed, out needed)) return -1;
        IntPtr sid = Marshal.ReadIntPtr(buf); // TOKEN_MANDATORY_LABEL.Label.Sid
        int count = Marshal.ReadByte(GetSidSubAuthorityCount(sid));
        if (count < 1) return -1;
        return Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)(count - 1)));
      } finally { Marshal.FreeHGlobal(buf); }
    } finally { CloseHandle(token); }
  }

  // Свой уровень за жизнь процесса не меняется — читается один раз.
  static int selfLevel = int.MinValue;
  public static int SelfLevel() {
    if (selfLevel == int.MinValue) { bool denied; selfLevel = TokenLevel(GetCurrentProcess(), out denied); }
    return selfLevel;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr process, int flags, System.Text.StringBuilder name, ref int size);
  static string ImageName(IntPtr process) {
    var sb = new System.Text.StringBuilder(1024);
    int size = sb.Capacity;
    if (!QueryFullProcessImageName(process, 0, sb, ref size)) return "";
    return System.IO.Path.GetFileNameWithoutExtension(sb.ToString(0, size));
  }

  // Окно в фокусе или null (фокуса нет: переключение окон, рабочий стол).
  public static LiverForeground Foreground() {
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero) return null;
    uint pid; GetWindowThreadProcessId(h, out pid);
    var sb = new System.Text.StringBuilder(512);
    GetWindowText(h, sb, sb.Capacity);
    var f = new LiverForeground { Title = sb.ToString(), App = "", Pid = (int)pid, Level = -1 };
    if (pid == 0) return f;
    IntPtr p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (p == IntPtr.Zero) {
      f.Denied = Marshal.GetLastWin32Error() == ERROR_ACCESS_DENIED;
      // Процесс не открыть — имя по списку процессов (редкий случай, дороже).
      try { using (var proc = Process.GetProcessById((int)pid)) f.App = proc.ProcessName; } catch { /* процесс уже вышел — без имени */ }
      return f;
    }
    try {
      // Имя — по уже открытому процессу: без снимка всех процессов на каждый ввод.
      f.App = ImageName(p);
      bool denied; f.Level = TokenLevel(p, out denied); f.Denied = denied;
    } finally { CloseHandle(p); }
    return f;
  }

  // Сколько миллисекунд без ввода человека (GetLastInputInfo): аренда «владелец» снимается,
  // когда он 5 минут не трогал мышь и клавиатуру (console-core/computer-lease.mjs).
  [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
  public static long IdleMs() {
    LASTINPUTINFO info = new LASTINPUTINFO();
    info.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
    if (!GetLastInputInfo(ref info)) return -1;
    return (long)unchecked((uint)Environment.TickCount - info.dwTime);
  }

  static void Send(INPUT[] list) {
    if (SendInput((uint)list.Length, list, Marshal.SizeOf(typeof(INPUT))) != list.Length)
      throw new Exception("Windows не принял ввод: экран заблокирован или окно с правами администратора");
  }
  static INPUT Mouse(uint flags, uint data) { INPUT i = new INPUT(); i.type = MOUSE; i.u.mi.dwFlags = flags; i.u.mi.mouseData = data; return i; }
  static INPUT Key(ushort vk, ushort scan, uint flags) { INPUT i = new INPUT(); i.type = KEYBOARD; i.u.ki.wVk = vk; i.u.ki.wScan = scan; i.u.ki.dwFlags = flags; return i; }
  // Клавиша с кодом и скан-кодом: игры (сырой ввод) смотрят на скан-код.
  static INPUT VKey(ushort vk, bool ext, bool up) { return Key(vk, (ushort)MapVirtualKey(vk, 0), (ext ? EXTENDED : 0) | (up ? KEYUP : 0)); }
  static INPUT Rel(int dx, int dy) { INPUT i = new INPUT(); i.type = MOUSE; i.u.mi.dwFlags = MOVE; i.u.mi.dx = dx; i.u.mi.dy = dy; return i; }
  static uint ButtonFlag(string button, bool up) {
    if (button == "left") return up ? 0x0004u : 0x0002u;
    if (button == "right") return up ? 0x0010u : 0x0008u;
    if (button == "middle") return up ? 0x0040u : 0x0020u;
    throw new Exception("неизвестная кнопка: " + button);
  }

  // Курсор в точку. Windows отказала (SetCursorPos — ложь: в фокусе окно с правами выше наших) —
  // NOPLACE, и ничего не нажимать: computer.mjs скажет агенту, почему ввод не дошёл.
  static void Put(int x, int y) { if (!SetCursorPos(x, y)) throw new InvalidOperationException("NOPLACE"); }
  // Где курсор встал в точке агента (move, click, scroll, начало drag): Windows может и молча
  // не сдвинуть его (или программа держит мышь в своих границах). Дальше Tolerance пикселей (допуск — из команды computer.mjs,
  // PLACE_TOLERANCE_PX; -1 — не сверять) — NOPLACE до нажатия: клик мимо цели хуже, чем никакого.
  public static int Tolerance = -1;
  static void Place(int x, int y) {
    Put(x, y);
    POINT at;
    if (Tolerance < 0 || !GetCursorPos(out at)) return;
    if (Math.Abs(at.X - x) > Tolerance || Math.Abs(at.Y - y) > Tolerance) throw new InvalidOperationException("NOPLACE");
  }

  public static void Move(int x, int y) { Place(x, y); }

  public static void Click(int x, int y, string button, int count) {
    Place(x, y);
    uint down = 0x0002, up = 0x0004;
    if (button == "right") { down = 0x0008; up = 0x0010; }
    else if (button == "middle") { down = 0x0020; up = 0x0040; }
    for (int n = 0; n < count; n++) Send(new INPUT[] { Mouse(down, 0), Mouse(up, 0) });
  }

  // Владелец нажал Ctrl+Esc посреди долгого действия (печать, путь мыши, сдвиг) — бросить сразу,
  // а не доделывать: ответ команды тогда — STOPPED (основной цикл берёт текст изнутри ошибки).
  static void CheckStop() { if (LiverOverlay.StopRequested) throw new InvalidOperationException("STOPPED"); }

  public static void Drag(int x, int y, int toX, int toY) {
    CheckStop();
    Place(x, y);
    Send(new INPUT[] { Mouse(0x0002, 0) });
    try {
      for (int s = 1; s <= 20; s++) { CheckStop(); Put(x + (toX - x) * s / 20, y + (toY - y) * s / 20); Thread.Sleep(15); }
    } finally { Send(new INPUT[] { Mouse(0x0004, 0) }); }
  }

  // Путь «как рукой» от computer.mjs (humanPath): точки [x1, y1, x2, y2, …] через stepMs.
  public static void Glide(int[] xy, int stepMs) {
    if (xy == null) return;
    for (int i = 0; i + 1 < xy.Length; i += 2) { CheckStop(); Put(xy[i], xy[i + 1]); Thread.Sleep(stepMs); }
  }

  // Перетаскивание по пути: нажать, провести, отпустить — с паузами, как человек. Остановка
  // посреди пути — кнопка всё равно отпускается.
  public static void DragPath(int x, int y, int[] xy, int toX, int toY, int stepMs) {
    CheckStop();
    Place(x, y);
    Send(new INPUT[] { Mouse(0x0002, 0) });
    try {
      Thread.Sleep(60);
      Glide(xy, stepMs);
      CheckStop();
      Put(toX, toY);
      Thread.Sleep(60);
    } finally { Send(new INPUT[] { Mouse(0x0004, 0) }); }
  }

  // Модификаторы на время действия (shift+перетаскивание и т. п.).
  public static void KeysDown(ushort[] vks, bool[] extended) {
    INPUT[] list = new INPUT[vks.Length];
    for (int i = 0; i < vks.Length; i++) list[i] = VKey(vks[i], extended[i], false);
    if (list.Length > 0) Send(list);
  }
  public static void KeysUp(ushort[] vks, bool[] extended) {
    INPUT[] list = new INPUT[vks.Length];
    for (int i = 0; i < vks.Length; i++) list[i] = VKey(vks[vks.Length - 1 - i], extended[vks.Length - 1 - i], true);
    if (list.Length > 0) Send(list);
  }

  // Зажатое агентом через вызовы (computer_hold): держится, пока агент не отпустит. Отпускает
  // всё ReleaseHeld — из Deactivate (done, 30 с без действий, Ctrl+Esc человека, выход).
  class Held { public ushort Vk; public bool Ext; public string Name; }
  static readonly object heldLock = new object();
  static readonly System.Collections.Generic.List<Held> heldKeys = new System.Collections.Generic.List<Held>();
  static readonly System.Collections.Generic.List<string> heldButtons = new System.Collections.Generic.List<string>();

  public static void HoldKeys(ushort[] vks, bool[] extended, string[] names) {
    lock (heldLock) {
      for (int i = 0; i < vks.Length; i++) {
        ushort vk = vks[i];
        if (heldKeys.Exists(h => h.Vk == vk)) continue;
        Send(new INPUT[] { VKey(vk, extended[i], false) });
        heldKeys.Add(new Held { Vk = vk, Ext = extended[i], Name = names[i] });
      }
    }
  }
  public static void UnholdKeys(ushort[] vks) {
    lock (heldLock) {
      for (int i = vks.Length - 1; i >= 0; i--) {
        ushort vk = vks[i];
        Held h = heldKeys.Find(x => x.Vk == vk);
        if (h == null) continue;
        heldKeys.Remove(h);
        Send(new INPUT[] { VKey(h.Vk, h.Ext, true) });
      }
    }
  }
  public static void HoldButton(string button) {
    lock (heldLock) {
      if (heldButtons.Contains(button)) return;
      Send(new INPUT[] { Mouse(ButtonFlag(button, false), 0) });
      heldButtons.Add(button);
    }
  }
  public static void UnholdButton(string button) {
    lock (heldLock) {
      if (!heldButtons.Remove(button)) return;
      Send(new INPUT[] { Mouse(ButtonFlag(button, true), 0) });
    }
  }
  // Отпустить всё зажатое; не бросает: зовётся при любом конце работы.
  public static void ReleaseHeld() {
    lock (heldLock) {
      for (int i = heldKeys.Count - 1; i >= 0; i--) { try { Send(new INPUT[] { VKey(heldKeys[i].Vk, heldKeys[i].Ext, true) }); } catch { } }
      foreach (string b in heldButtons) { try { Send(new INPUT[] { Mouse(ButtonFlag(b, true), 0) }); } catch { } }
      heldKeys.Clear();
      heldButtons.Clear();
    }
  }
  // Прошлый процесс упал с зажатым: отпустить те же клавиши и кнопки (состояние — общее для Windows).
  public static void Unstick(ushort[] vks, bool[] extended, string[] buttons) {
    for (int i = vks.Length - 1; i >= 0; i--) { try { Send(new INPUT[] { VKey(vks[i], extended[i], true) }); } catch { } }
    foreach (string b in buttons) { try { Send(new INPUT[] { Mouse(ButtonFlag(b, true), 0) }); } catch { } }
  }
  public static string[] HeldKeyNames() { lock (heldLock) return heldKeys.ConvertAll(h => h.Name).ToArray(); }
  public static string[] HeldButtonNames() { lock (heldLock) return heldButtons.ToArray(); }

  // Относительный сдвиг шагами [dx1, dy1, dx2, dy2, …] через stepMs (computer_move_by).
  public static void MoveBy(int[] steps, int stepMs) {
    if (steps == null) return;
    for (int i = 0; i + 1 < steps.Length; i += 2) {
      CheckStop();
      Send(new INPUT[] { Rel(steps[i], steps[i + 1]) });
      if (stepMs > 0 && i + 3 < steps.Length) Thread.Sleep(stepMs);
    }
  }

  public static void Scroll(int x, int y, int clicks) {
    Place(x, y);
    Send(new INPUT[] { Mouse(WHEEL, unchecked((uint)(-clicks * 120))) });
  }

  public static void Type(string text) {
    foreach (char c in text) {
      CheckStop();
      if (c == '\r') continue;
      if (c == '\n') { Send(new INPUT[] { Key(0x0D, 0, 0), Key(0x0D, 0, KEYUP) }); continue; }
      Send(new INPUT[] { Key(0, c, UNICODE), Key(0, c, UNICODE | KEYUP) });
    }
  }

  // Сочетание: модификаторы нажать по порядку, отпустить в обратном.
  public static void Keys(ushort[] vks, bool[] extended) {
    INPUT[] list = new INPUT[vks.Length * 2];
    for (int i = 0; i < vks.Length; i++) list[i] = VKey(vks[i], extended[i], false);
    for (int i = 0; i < vks.Length; i++) list[vks.Length + i] = VKey(vks[vks.Length - 1 - i], extended[vks.Length - 1 - i], true);
    Send(list);
  }

  // Снимок прямоугольника экрана (физические пиксели, общий рабочий стол всех мониторов),
  // уменьшенный так, чтобы влезть в maxW x maxH.
  [StructLayout(LayoutKind.Sequential)] struct CURSORINFO { public int cbSize; public int flags; public IntPtr hCursor; public POINT pt; }
  [StructLayout(LayoutKind.Sequential)] struct CURSORICON { public bool fIcon; public int xHotspot; public int yHotspot; public IntPtr hbmMask; public IntPtr hbmColor; }
  [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CURSORINFO info);
  [DllImport("user32.dll", EntryPoint = "GetIconInfo")] static extern bool GetCursorIconInfo(IntPtr icon, out CURSORICON info);
  [DllImport("user32.dll")] static extern bool DrawIconEx(IntPtr dc, int x, int y, IntPtr icon, int w, int h, int step, IntPtr brush, int flags);
  [DllImport("gdi32.dll", EntryPoint = "DeleteObject")] static extern bool DeleteGdiObject(IntPtr obj);

  // Курсор мыши на снимок: CopyFromScreen его не снимает. Значок — тот, что сейчас у системы
  // (пока работает агент — его синий курсор), в точке с учётом «горячей точки».
  // Не DrawIconEx в снимок: в контекст рисования GDI+ он кладёт значок без прозрачности, и
  // мягкая тень курсора выходила чёрной рваной каймой (владелец, 16.12.2026: «пиксели
  // битые»). Icon.ToBitmap прозрачность сохраняет — снимок кладётся как картинка.
  static void DrawCursor(Graphics g, int x, int y) {
    CURSORINFO ci = new CURSORINFO(); ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
    if (!GetCursorInfo(ref ci) || (ci.flags & 1) == 0 || ci.hCursor == IntPtr.Zero) return;
    CURSORICON ii;
    int hx = 0, hy = 0;
    if (GetCursorIconInfo(ci.hCursor, out ii)) {
      hx = ii.xHotspot; hy = ii.yHotspot;
      if (ii.hbmMask != IntPtr.Zero) DeleteGdiObject(ii.hbmMask);
      if (ii.hbmColor != IntPtr.Zero) DeleteGdiObject(ii.hbmColor);
    }
    DrawCursorAt(g, ci.hCursor, ci.pt.X - x - hx, ci.pt.Y - y - hy);
  }

  public static void DrawCursorAt(Graphics g, IntPtr cursor, int left, int top) {
    try {
      using (Icon icon = Icon.FromHandle(cursor))
      using (Bitmap art = icon.ToBitmap()) g.DrawImage(art, left, top, art.Width, art.Height);
    } catch {
      IntPtr dc = g.GetHdc();
      try { DrawIconEx(dc, left, top, cursor, 0, 0, 0, IntPtr.Zero, 3); } finally { g.ReleaseHdc(dc); }
    }
  }

  public static int[] Screenshot(string path, int x, int y, int w, int h, int maxW, int maxH, bool cursor) {
    double k = Math.Min(1.0, Math.Min((double)maxW / w, (double)maxH / h));
    int ow = Math.Max(1, (int)Math.Round(w * k)), oh = Math.Max(1, (int)Math.Round(h * k));
    using (Bitmap full = new Bitmap(w, h, PixelFormat.Format24bppRgb)) {
      using (Graphics g = Graphics.FromImage(full)) { g.CopyFromScreen(x, y, 0, 0, new Size(w, h)); if (cursor) DrawCursor(g, x, y); }
      using (Bitmap small = new Bitmap(ow, oh, PixelFormat.Format24bppRgb)) {
        using (Graphics g = Graphics.FromImage(small)) { g.InterpolationMode = InterpolationMode.HighQualityBicubic; g.DrawImage(full, 0, 0, ow, oh); }
        small.Save(path, ImageFormat.Png);
      }
    }
    return new int[] { ow, oh };
  }
}
'@

[LiverDesk]::Init()
# Надписи владельцу на языке панели (computer.mjs → LIVER_COMPUTER_UI).
if ($env:LIVER_COMPUTER_UI) {
  try {
    $ui = $env:LIVER_COMPUTER_UI | ConvertFrom-Json
    if ($ui.agent) { [LiverOverlay]::TextAgent = [string]$ui.agent }
    if ($ui.banner) { [LiverOverlay]::TextBanner = [string]$ui.banner }
    if ($ui.hint) { [LiverOverlay]::TextHint = [string]$ui.hint }
    if ($ui.taken) { [LiverOverlay]::TextTaken = [string]$ui.taken }
  } catch { }
}
# Курсор после прошлой аварии — обратно к обычному.
[LiverOverlay]::RestoreCursors()
[LiverOverlay]::Start()

$named = @{
  'enter' = 0x0D; 'return' = 0x0D; 'tab' = 0x09; 'esc' = 0x1B; 'escape' = 0x1B; 'space' = 0x20;
  'backspace' = 0x08; 'delete' = 0x2E; 'del' = 0x2E; 'insert' = 0x2D; 'home' = 0x24; 'end' = 0x23;
  'pageup' = 0x21; 'pagedown' = 0x22; 'left' = 0x25; 'up' = 0x26; 'right' = 0x27; 'down' = 0x28;
  'ctrl' = 0x11; 'control' = 0x11; 'shift' = 0x10; 'alt' = 0x12; 'win' = 0x5B; 'cmd' = 0x5B; 'super' = 0x5B;
  'printscreen' = 0x2C; 'capslock' = 0x14; 'menu' = 0x5D
}
# Эти клавиши — «расширенные»: без флага часть программ видит цифровую клавиатуру.
$extendedKeys = @(0x2E, 0x2D, 0x24, 0x23, 0x21, 0x22, 0x25, 0x26, 0x27, 0x28, 0x5B, 0x5D)

function Resolve-Key([string]$name) {
  $n = $name.Trim().ToLowerInvariant()
  if ($named.ContainsKey($n)) { return [int]$named[$n] }
  if ($n -match '^f([1-9]|1[0-9]|2[0-4])$') { return 0x6F + [int]$Matches[1] }
  if ($n -match '^[a-z0-9]$') { return [int][char]$n.ToUpperInvariant() }
  throw "неизвестная клавиша: $name"
}

# Человек нажал Ctrl+Esc — до команды resume агент ничего не делает: её присылает роутер,
# только когда владелец снова написал в личку.
function Assert-Free {
  if ([LiverOverlay]::StopRequested) { throw 'STOPPED' }
  [LiverOverlay]::Activate()
}

# Зажатые на время действия клавиши (modifiers) и путь «как рукой» (path, stepMs).
function Invoke-Held($cmd, [scriptblock]$body) {
  $vks = [uint16[]]@(@($cmd.mods) | Where-Object { $_ } | ForEach-Object { Resolve-Key ([string]$_) })
  $ext = [bool[]]@($vks | ForEach-Object { $extendedKeys -contains [int]$_ })
  if ($vks.Count) { [LiverDesk]::KeysDown($vks, $ext) }
  try { & $body } finally { if ($vks.Count) { [LiverDesk]::KeysUp($vks, $ext) } }
}
# Клавиши команды: коды, «расширенность» и имена (для ответа, что зажато). Неизвестная
# клавиша — ошибка до того, как что-то нажато.
function Resolve-Keys($cmd) {
  $names = [string[]]@(@($cmd.keys) | Where-Object { $_ } | ForEach-Object { ([string]$_).Trim().ToLowerInvariant() })
  $vks = [uint16[]]@($names | ForEach-Object { Resolve-Key $_ })
  $ext = [bool[]]@($vks | ForEach-Object { $extendedKeys -contains [int]$_ })
  return @{ names = $names; vks = $vks; ext = $ext }
}
function Invoke-Glide($cmd) {
  if ($cmd.path) { [LiverDesk]::Glide([int[]]@($cmd.path), [Math]::Max(1, [int]$cmd.stepMs)) }
}

function Invoke-Op($cmd) {
  # Допуск сверки курсора до нажатия (LiverDesk.Place) — из команды; нет его — не сверять.
  [LiverDesk]::Tolerance = $(if ($null -ne $cmd.tolerance) { [int]$cmd.tolerance } else { -1 })
  # Отпустить можно всегда, даже на заблокированном экране и после Ctrl+Esc.
  if (@('release', 'up', 'unstick', 'idle') -notcontains $cmd.op -and -not [LiverDesk]::DesktopAvailable()) { throw 'экран заблокирован: разблокируйте компьютер' }
  if (@('screenshot', 'windows', 'move', 'click', 'drag', 'scroll', 'type', 'keys', 'down', 'moveBy', 'keep') -contains $cmd.op) { Assert-Free }
  switch ($cmd.op) {
    'screens' {
      $c = [LiverDesk]::Cursor()
      $list = @([System.Windows.Forms.Screen]::AllScreens | ForEach-Object { @{ x = $_.Bounds.X; y = $_.Bounds.Y; w = $_.Bounds.Width; h = $_.Bounds.Height; primary = $_.Primary } })
      return @{ screens = $list; cx = $c.X; cy = $c.Y }
    }
    'screenshot' {
      $r = [LiverDesk]::Screenshot([string]$cmd.path, [int]$cmd.x, [int]$cmd.y, [int]$cmd.w, [int]$cmd.h, [int]$cmd.maxW, [int]$cmd.maxH, ($cmd.cursor -ne $false))
      $c = [LiverDesk]::Cursor()
      return @{ ow = $r[0]; oh = $r[1]; cx = $c.X; cy = $c.Y }
    }
    'windows' {
      $list = @([LiverDesk]::ListWindows(40) | ForEach-Object { @{ id = $_.Id; title = $_.Title; app = $_.App; x = $_.X; y = $_.Y; w = $_.W; h = $_.H } })
      return @{ windows = $list }
    }
    # Окно в фокусе и уровни целостности (UIPI) перед вводом: дойдёт ли он, решает computer.mjs. Ничего не нажимает.
    'foreground' {
      $f = [LiverDesk]::Foreground()
      $fg = $null
      if ($f) { $fg = @{ title = $f.Title; app = $f.App; pid = $f.Pid; level = $f.Level; denied = $f.Denied } }
      return @{ self = [LiverDesk]::SelfLevel(); fg = $fg }
    }
    'resume' { [LiverOverlay]::StopRequested = $false; return @{} }
    # Резерв (computer_reserve): плашка и перехват держатся без действий; после Ctrl+Esc — STOPPED (Assert-Free).
    'keep' { return @{} }
    # Простой ввода человека — и на заблокированном экране: ничего не нажимает и не перехватывает.
    'idle' { $ms = [LiverDesk]::IdleMs(); if ($ms -lt 0) { return @{} }; return @{ idleMs = $ms } }
    # stopped — владелец нажал Ctrl+Esc до «закончил»: аренда тогда ему, а не следующему агенту.
    'release' { [LiverOverlay]::Release(); return @{ stopped = [LiverOverlay]::StopRequested } }
    'move' { Invoke-Held $cmd { Invoke-Glide $cmd; [LiverDesk]::Move([int]$cmd.x, [int]$cmd.y) }; return @{} }
    'click' { Invoke-Held $cmd { Invoke-Glide $cmd; [LiverDesk]::Click([int]$cmd.x, [int]$cmd.y, [string]$cmd.button, [int]$cmd.count) }; return @{} }
    'drag' {
      Invoke-Held $cmd {
        Invoke-Glide $cmd
        if ($cmd.dragPath) { [LiverDesk]::DragPath([int]$cmd.x, [int]$cmd.y, [int[]]@($cmd.dragPath), [int]$cmd.toX, [int]$cmd.toY, [Math]::Max(1, [int]$cmd.stepMs)) }
        else { [LiverDesk]::Drag([int]$cmd.x, [int]$cmd.y, [int]$cmd.toX, [int]$cmd.toY) }
      }
      return @{}
    }
    'scroll' { Invoke-Held $cmd { Invoke-Glide $cmd; [LiverDesk]::Scroll([int]$cmd.x, [int]$cmd.y, [int]$cmd.clicks) }; return @{} }
    'type' { [LiverDesk]::Type([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$cmd.text))); return @{} }
    'keys' {
      $vks = [uint16[]]@($cmd.keys | ForEach-Object { Resolve-Key $_ })
      $ext = [bool[]]@($vks | ForEach-Object { $extendedKeys -contains [int]$_ })
      [LiverDesk]::Keys($vks, $ext)
      return @{}
    }
    # Нажать и держать (computer_hold): клавиши и/или кнопка мыши там, где курсор.
    'down' {
      $k = Resolve-Keys $cmd
      if ($k.vks.Count) { [LiverDesk]::HoldKeys($k.vks, $k.ext, $k.names) }
      if ($cmd.button) { [LiverDesk]::HoldButton([string]$cmd.button) }
      return @{}
    }
    # Отпустить зажатое: названное или всё (all). После Ctrl+Esc всё уже отпущено — сказать агенту.
    'up' {
      if ($cmd.all) { [LiverDesk]::ReleaseHeld() }
      else {
        $k = Resolve-Keys $cmd
        if ($k.vks.Count) { [LiverDesk]::UnholdKeys($k.vks) }
        if ($cmd.button) { [LiverDesk]::UnholdButton([string]$cmd.button) }
      }
      if ([LiverOverlay]::StopRequested) { throw 'STOPPED' }
      return @{}
    }
    'unstick' {
      $k = Resolve-Keys $cmd
      [LiverDesk]::Unstick($k.vks, $k.ext, [string[]]@(@($cmd.buttons) | Where-Object { $_ }))
      return @{}
    }
    # Относительный сдвиг мыши (computer_move_by): шаги [dx1, dy1, …] через stepMs.
    'moveBy' { [LiverDesk]::MoveBy([int[]]@($cmd.steps), [Math]::Max(0, [int]$cmd.stepMs)); return @{} }
    default { throw "неизвестная команда: $($cmd.op)" }
  }
}

try {
  while ($null -ne ($line = [Console]::In.ReadLine())) {
    if (-not $line.Trim()) { continue }
    $id = $null
    try {
      $cmd = $line | ConvertFrom-Json
      $id = $cmd.id
      $result = Invoke-Op $cmd
      $result.id = $id
      $result.ok = $true
    } catch {
      # Остановка (LiverDesk.CheckStop) и отказ Windows поставить курсор (NOPLACE) изнутри метода
      # .NET приходят обёрнутыми — достать код.
      $err = $_.Exception
      $inner = $err; while ($inner.InnerException) { $inner = $inner.InnerException }
      $result = @{ id = $id; ok = $false; error = $(if (@('STOPPED', 'NOPLACE') -contains $inner.Message) { $inner.Message } else { $err.Message }) }
    }
    # Что зажато — в каждом ответе: computer.mjs отпустит это, если процесс упадёт.
    $result.heldKeys = @([LiverDesk]::HeldKeyNames())
    $result.heldButtons = @([LiverDesk]::HeldButtonNames())
    [Console]::Out.WriteLine(($result | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
  }
} finally {
  # Сессия закончилась: зажатое отпустить, ввод человеку, обычный курсор, плашку убрать.
  try { [LiverDesk]::ReleaseHeld() } catch { }
  try { [LiverOverlay]::Release() } catch { }
  [LiverOverlay]::RestoreCursors()
}
