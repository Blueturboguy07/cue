# Reads one command per line from stdin, answers one line.
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System; using System.Text; using System.Threading; using System.Runtime.InteropServices; using System.Collections.Generic;
public static class In {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out P p);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int x, int y, uint d, UIntPtr e);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowDisplayAffinity(IntPtr h, out uint a);
  [DllImport("user32.dll")] public static extern uint SendInput(uint n, INPUT[] i, int c);
  [DllImport("user32.dll")] public static extern bool EnumWindows(CB c, IntPtr l); public delegate bool CB(IntPtr h, IntPtr l);
  public struct P { public int X, Y; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct DM { [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string n; public short a, b, size, extra; public int fields, x, y, o, fo; public short c, du, yr, tt, co; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string form; public short lp; public int bpp, w, h, fl, fr, i1, i2, i3, i4, i5, i6, i7, i8; }
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int ChangeDisplaySettingsW(ref DM d, int f);
  public static int Res(int w, int h) { var d = new DM(); d.size = (short)Marshal.SizeOf(typeof(DM)); d.fields = 0x180000; d.w = w; d.h = h; return ChangeDisplaySettingsW(ref d, 0); }
  [StructLayout(LayoutKind.Sequential)] public struct KI { public ushort vk, scan; public uint flags, time; public IntPtr extra; public int pad1, pad2; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public KI ki; }
  static void K(ushort vk, ushort sc, uint f) { var i = new INPUT[1]; i[0].type = 1; i[0].ki.vk = vk; i[0].ki.scan = sc; i[0].ki.flags = f; SendInput(1, i, Marshal.SizeOf(typeof(INPUT))); Thread.Sleep(8); }
  public static void Type(string s) { foreach (char c in s) { K(0, c, 4); K(0, c, 6); } }
  public static void Key(ushort vk, bool ctrl, bool shift) { if (ctrl) K(0x11,0,0); if (shift) K(0x10,0,0); K(vk,0,0); K(vk,0,2); if (shift) K(0x10,0,2); if (ctrl) K(0x11,0,2); }
  public static void Glide(int x, int y) { P p; GetCursorPos(out p); for (int i = 1; i <= 12; i++) { SetCursorPos(p.X + (x - p.X) * i / 12, p.Y + (y - p.Y) * i / 12); mouse_event(1, 0, 0, 0, UIntPtr.Zero); Thread.Sleep(15); } }
  public static void Click(int x, int y, string how) { Glide(x, y); Thread.Sleep(300); uint d = how == "right" ? 8u : 2u, u = how == "right" ? 16u : 4u; for (int i = 0; i < (how == "double" ? 2 : 1); i++) { mouse_event(d,0,0,0,UIntPtr.Zero); Thread.Sleep(20); mouse_event(u,0,0,0,UIntPtr.Zero); Thread.Sleep(20); } }
  public static void Drag(int x, int y, int a, int b) { Glide(x, y); Thread.Sleep(300); mouse_event(2,0,0,0,UIntPtr.Zero); Thread.Sleep(100); Glide(a, b); Thread.Sleep(100); mouse_event(4,0,0,0,UIntPtr.Zero); }
  static string N(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); string n = "?"; try { n = System.Diagnostics.Process.GetProcessById((int)p).ProcessName; } catch {} return n; }
  public static string Front() { var h = GetForegroundWindow(); var s = new StringBuilder(80); GetClassName(h, s, 80); return h == IntPtr.Zero ? "none" : N(h) + (N(h) == "chrome" || N(h) == "cue" ? "" : ":" + s); }
  public static string Wins(string name) { var o = new List<string>(); EnumWindows((h, l) => { if (IsWindowVisible(h) && N(h) == name) { int x = GetWindowLong(h, -20); uint a; GetWindowDisplayAffinity(h, out a); var t = new StringBuilder(80); GetWindowText(h, t, 80); o.Add("'" + t + "' top=" + ((x & 8) != 0) + " noactivate=" + ((x & 0x8000000) != 0) + " tool=" + ((x & 0x80) != 0) + " affinity=" + a); } return true; }, IntPtr.Zero); return string.Join(" | ", o); }
  public static void Shot(string f) { var b = System.Windows.Forms.SystemInformation.VirtualScreen; using (var m = new System.Drawing.Bitmap(b.Width, b.Height)) { using (var g = System.Drawing.Graphics.FromImage(m)) g.CopyFromScreen(b.Location, System.Drawing.Point.Empty, b.Size); m.Save(f); } }
}
'@
while ($null -ne ($l = [Console]::In.ReadLine())) {
  $c = $l | ConvertFrom-Json; $r = 'ok'
  try { switch ($c[0]) {
    'front' { $r = [In]::Front() } 'click' { [In]::Click([int]$c[1], [int]$c[2], [string]$c[3]) } 'drag' { [In]::Drag([int]$c[1], [int]$c[2], [int]$c[3], [int]$c[4]) }
    'type' { [In]::Type([string]$c[1]) } 'key' { [In]::Key([int]$c[1], ([string]$c[2]).Contains('ctrl'), ([string]$c[2]).Contains('shift')) }
    'wins' { $r = [In]::Wins([string]$c[1]) } 'shot' { [In]::Shot([string]$c[1]) }
    'res' { $r = [In]::Res([int]$c[1], [int]$c[2]) }
    'clipget' { $r = [string](Get-Clipboard -Raw) } 'clipset' { Set-Clipboard -Value ([string]$c[1]) }
    'uia' { Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes; $root = [Windows.Automation.AutomationElement]::RootElement
      $w = $root.FindAll('Children', [Windows.Automation.Condition]::TrueCondition) | Where-Object { $_.Current.Name -eq 'cue' } | Select-Object -First 1
      $e = $null; for ($i = 0; $i -lt 25 -and -not $e; $i++) { $e = $w.FindFirst('Descendants', (New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Edit))); Start-Sleep -Milliseconds 400 }
      if ($e) { $e.SetFocus(); $r = 'focus set' } else { $r = "no edit found in '$($w.Current.ClassName)', parts: $($w.FindAll('Descendants', [Windows.Automation.Condition]::TrueCondition).Count)" } }
  } } catch { $r = "error: $($_.Exception.Message)" }
  [Console]::Out.WriteLine((ConvertTo-Json -Compress $r)); [Console]::Out.Flush()
}
