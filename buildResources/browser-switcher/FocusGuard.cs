using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace HedraFocusGuard
{
    internal static class Program
    {
        private const int SW_HIDE = 0;
        private const int SW_SHOWNOACTIVATE = 4;
        private const int SW_SHOWMINNOACTIVE = 7;
        private const int SW_RESTORE = 9;
        private const int GWL_EXSTYLE = -20;
        private const int WS_EX_TOOLWINDOW = 0x00000080;
        private const uint SWP_NOSIZE = 0x0001;
        private const uint SWP_NOMOVE = 0x0002;
        private const uint SWP_NOACTIVATE = 0x0010;
        private static readonly IntPtr HWND_BOTTOM = new IntPtr(1);

        private const int VK_LBUTTON = 0x01;
        private const int VK_RBUTTON = 0x02;
        private const int VK_MBUTTON = 0x04;
        private const int VK_MENU = 0x12; // Alt
        private const int VK_LWIN = 0x5B;
        private const int VK_RWIN = 0x5C;

        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll")]
        private static extern bool IsWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool BringWindowToTop(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern int GetWindowLong(IntPtr hWnd, int nIndex);

        [DllImport("user32.dll")]
        private static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

        [DllImport("user32.dll")]
        private static extern short GetAsyncKeyState(int vKey);

        [DllImport("user32.dll")]
        private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

        [DllImport("user32.dll")]
        private static extern bool AllowSetForegroundWindow(int dwProcessId);

        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentThreadId();

        private enum GuardMode { Hide, Soft }

        private sealed class RecentWindow
        {
            public IntPtr Hwnd;
            public int Pid;
            public string Name;
        }

        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
        private static readonly object StateLock = new object();
        private static readonly Dictionary<int, GuardMode> Protected = new Dictionary<int, GuardMode>();
        private static readonly Dictionary<int, DateTime> RegisteredAt = new Dictionary<int, DateTime>();
        private static readonly List<RecentWindow> Recent = new List<RecentWindow>();

        private static bool enabled = true;
        private static DateTime pausedUntil = DateTime.MinValue;
        private static DateTime lastMouseDownAt = DateTime.MinValue;
        private static DateTime lastModifierDownAt = DateTime.MinValue;
        private static IntPtr lastForegroundHwnd = IntPtr.Zero;

        private static void Emit(Dictionary<string, object> payload)
        {
            long nowMs = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
            payload["t"] = nowMs;
            lock (Json)
            {
                Console.WriteLine(Json.Serialize(payload));
                Console.Out.Flush();
            }
        }

        private static bool IsActiveNow()
        {
            return enabled && DateTime.UtcNow >= pausedUntil;
        }

        private static bool JustRegistered(int pid)
        {
            DateTime ts;
            return RegisteredAt.TryGetValue(pid, out ts) && (DateTime.UtcNow - ts).TotalSeconds < 8.0;
        }

        private static bool IsProcessAlive(int pid)
        {
            try
            {
                using (Process p = Process.GetProcessById(pid))
                {
                    return !p.HasExited;
                }
            }
            catch
            {
                return false;
            }
        }

        private static string GetProcessNameSafe(int pid)
        {
            try
            {
                using (Process p = Process.GetProcessById(pid))
                {
                    return p.ProcessName;
                }
            }
            catch
            {
                return "";
            }
        }

        private static string UserIntentReason()
        {
            DateTime now = DateTime.UtcNow;
            if ((now - lastMouseDownAt).TotalSeconds < 1.0) return "mouse";
            if ((now - lastModifierDownAt).TotalSeconds < 0.8) return "alt";
            return null;
        }

        private static void RememberForeground(IntPtr hwnd, int pid)
        {
            if (hwnd == IntPtr.Zero || pid <= 0) return;
            string name = GetProcessNameSafe(pid);
            Recent.RemoveAll(delegate (RecentWindow r)
            {
                return r.Hwnd == hwnd || r.Pid == pid || !IsWindow(r.Hwnd) || !IsProcessAlive(r.Pid);
            });
            Recent.Insert(0, new RecentWindow { Hwnd = hwnd, Pid = pid, Name = name });
            if (Recent.Count > 8) Recent.RemoveRange(8, Recent.Count - 8);
        }

        private static RecentWindow FindLastOther()
        {
            for (int i = 0; i < Recent.Count; i++)
            {
                RecentWindow r = Recent[i];
                if (!Protected.ContainsKey(r.Pid) && IsWindow(r.Hwnd) && IsProcessAlive(r.Pid))
                {
                    return r;
                }
            }
            return null;
        }

        private static bool RestoreWindow(IntPtr hWnd)
        {
            if (hWnd == IntPtr.Zero || !IsWindow(hWnd)) return false;
            try
            {
                if (IsIconic(hWnd)) ShowWindow(hWnd, SW_RESTORE);
                AllowSetForegroundWindow(-1);
                IntPtr fg = GetForegroundWindow();
                uint fgPid;
                uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
                uint curThread = GetCurrentThreadId();
                uint targetPid;
                uint targetThread = GetWindowThreadProcessId(hWnd, out targetPid);
                bool attFg = fgThread != 0 && fgThread != curThread && AttachThreadInput(curThread, fgThread, true);
                bool attTarget = targetThread != 0 && targetThread != curThread && AttachThreadInput(curThread, targetThread, true);
                try
                {
                    BringWindowToTop(hWnd);
                    return SetForegroundWindow(hWnd);
                }
                finally
                {
                    if (attTarget) AttachThreadInput(curThread, targetThread, false);
                    if (attFg) AttachThreadInput(curThread, fgThread, false);
                }
            }
            catch
            {
                return false;
            }
        }

        private static List<IntPtr> GetWindowsForPid(int targetPid)
        {
            List<IntPtr> list = new List<IntPtr>();
            EnumWindows(delegate (IntPtr hWnd, IntPtr lParam)
            {
                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                if ((int)pid != targetPid) return true;
                int ex = GetWindowLong(hWnd, GWL_EXSTYLE);
                if ((ex & WS_EX_TOOLWINDOW) != 0) return true;
                if (GetWindow(hWnd, 4) != IntPtr.Zero) return true;
                list.Add(hWnd);
                return true;
            }, IntPtr.Zero);
            return list;
        }

        private static void HidePidWindows(int pid)
        {
            List<IntPtr> wins = GetWindowsForPid(pid);
            for (int i = 0; i < wins.Count; i++)
            {
                if (IsWindowVisible(wins[i]) && !IsIconic(wins[i]))
                {
                    ShowWindow(wins[i], SW_SHOWMINNOACTIVE);
                }
            }
        }

        private static void SoftDemoteWindow(IntPtr hWnd)
        {
            if (hWnd == IntPtr.Zero || !IsWindow(hWnd)) return;
            SetWindowPos(hWnd, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        }

        private static void UnhideAllChrome()
        {
            int count = 0;
            Process[] procs = Process.GetProcessesByName("chrome");
            HashSet<int> chromePids = new HashSet<int>();
            for (int i = 0; i < procs.Length; i++)
            {
                try
                {
                    int pid = procs[i].Id;
                    GuardMode mode;
                    if (Protected.TryGetValue(pid, out mode) && mode == GuardMode.Hide) continue;
                    chromePids.Add(pid);
                }
                catch { }
            }
            EnumWindows(delegate (IntPtr hWnd, IntPtr lParam)
            {
                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                if (!chromePids.Contains((int)pid)) return true;
                int ex = GetWindowLong(hWnd, GWL_EXSTYLE);
                if ((ex & WS_EX_TOOLWINDOW) != 0) return true;
                if (!IsWindowVisible(hWnd) && GetWindow(hWnd, 4) == IntPtr.Zero)
                {
                    ShowWindow(hWnd, SW_SHOWNOACTIVATE);
                    count++;
                }
                return true;
            }, IntPtr.Zero);
            Emit(new Dictionary<string, object> { { "ev", "unhide_all" }, { "count", count } });
        }

        private static void HandleCommand(string line)
        {
            if (string.IsNullOrEmpty(line)) return;
            string[] parts = line.Trim().Split(new[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length == 0) return;
            string cmd = parts[0];
            int num = 0;
            bool hasNum = parts.Length > 1 && int.TryParse(parts[1], out num);

            lock (StateLock)
            {
                if (cmd == "protect" && hasNum && num > 0)
                {
                    Protected[num] = GuardMode.Hide;
                    RegisteredAt[num] = DateTime.UtcNow;
                    Emit(new Dictionary<string, object> { { "ev", "protect" }, { "pid", num }, { "mode", "hide" }, { "count", Protected.Count } });
                }
                else if (cmd == "soft" && hasNum && num > 0)
                {
                    Protected[num] = GuardMode.Soft;
                    RegisteredAt[num] = DateTime.UtcNow;
                    Emit(new Dictionary<string, object> { { "ev", "protect" }, { "pid", num }, { "mode", "soft" }, { "count", Protected.Count } });
                }
                else if (cmd == "unprotect" && hasNum)
                {
                    Protected.Remove(num);
                    Emit(new Dictionary<string, object> { { "ev", "unprotect" }, { "pid", num }, { "count", Protected.Count } });
                }
                else if (cmd == "unhide-all-chrome")
                {
                    UnhideAllChrome();
                }
                else if (cmd == "pause")
                {
                    double sec = 0;
                    if (parts.Length > 1) double.TryParse(parts[1], out sec);
                    pausedUntil = sec > 0 ? DateTime.UtcNow.AddSeconds(sec) : DateTime.MinValue;
                    Emit(new Dictionary<string, object> { { "ev", "pause" }, { "seconds", sec } });
                }
                else if (cmd == "enable")
                {
                    enabled = true;
                    Emit(new Dictionary<string, object> { { "ev", "enable" } });
                }
                else if (cmd == "disable")
                {
                    enabled = false;
                    Emit(new Dictionary<string, object> { { "ev", "disable" } });
                }
                else if (cmd == "quit")
                {
                    Environment.Exit(0);
                }
            }
        }

        private static void StdinReaderLoop()
        {
            try
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    HandleCommand(line);
                }
            }
            catch { }
            Environment.Exit(0);
        }

        private static int Main(string[] args)
        {
            Console.OutputEncoding = Encoding.UTF8;
            Thread reader = new Thread(StdinReaderLoop);
            reader.IsBackground = true;
            reader.Start();

            Emit(new Dictionary<string, object> { { "ev", "ready" }, { "axTrusted", true } });

            int tick = 0;
            while (true)
            {
                Thread.Sleep(50);
                tick++;

                if ((GetAsyncKeyState(VK_LBUTTON) & 0x8000) != 0 ||
                    (GetAsyncKeyState(VK_RBUTTON) & 0x8000) != 0 ||
                    (GetAsyncKeyState(VK_MBUTTON) & 0x8000) != 0)
                {
                    lastMouseDownAt = DateTime.UtcNow;
                }
                if ((GetAsyncKeyState(VK_MENU) & 0x8000) != 0 ||
                    (GetAsyncKeyState(VK_LWIN) & 0x8000) != 0 ||
                    (GetAsyncKeyState(VK_RWIN) & 0x8000) != 0)
                {
                    lastModifierDownAt = DateTime.UtcNow;
                }

                lock (StateLock)
                {
                    IntPtr fg = GetForegroundWindow();
                    uint fgPidU = 0;
                    if (fg != IntPtr.Zero) GetWindowThreadProcessId(fg, out fgPidU);
                    int fgPid = (int)fgPidU;

                    if (fg != IntPtr.Zero && fgPid > 0)
                    {
                        GuardMode mode;
                        bool isProtected = Protected.TryGetValue(fgPid, out mode);
                        if (!isProtected)
                        {
                            RememberForeground(fg, fgPid);
                            lastForegroundHwnd = fg;
                        }
                        else if (IsActiveNow() && (fg != lastForegroundHwnd || JustRegistered(fgPid)))
                        {
                            string reason = UserIntentReason();
                            if (reason != null)
                            {
                                Protected.Remove(fgPid);
                                Emit(new Dictionary<string, object> { { "ev", "allow" }, { "pid", fgPid }, { "reason", reason } });
                                RememberForeground(fg, fgPid);
                                lastForegroundHwnd = fg;
                            }
                            else
                            {
                                Stopwatch sw = Stopwatch.StartNew();
                                if (mode == GuardMode.Hide)
                                {
                                    HidePidWindows(fgPid);
                                }
                                else
                                {
                                    SoftDemoteWindow(fg);
                                }
                                RecentWindow prev = FindLastOther();
                                bool restored = prev != null && RestoreWindow(prev.Hwnd);
                                sw.Stop();
                                Emit(new Dictionary<string, object>
                                {
                                    { "ev", "intercept" },
                                    { "pid", fgPid },
                                    { "mode", mode == GuardMode.Hide ? "hide" : "soft" },
                                    { "restoreTo", prev != null ? prev.Name : "" },
                                    { "restored", restored },
                                    { "handleMs", (int)sw.ElapsedMilliseconds }
                                });
                            }
                        }
                    }

                    // 每 400ms 清理退出进程并对 Hide 模式隐藏暴露出来的窗口
                    if (tick % 8 == 0 && Protected.Count > 0)
                    {
                        List<int> pids = new List<int>(Protected.Keys);
                        for (int i = 0; i < pids.Count; i++)
                        {
                            int pid = pids[i];
                            if (!IsProcessAlive(pid))
                            {
                                Protected.Remove(pid);
                                Emit(new Dictionary<string, object> { { "ev", "exit" }, { "pid", pid }, { "count", Protected.Count } });
                                continue;
                            }
                            if (!IsActiveNow()) continue;
                            GuardMode m = Protected[pid];
                            if (m == GuardMode.Hide && pid != fgPid)
                            {
                                List<IntPtr> wins = GetWindowsForPid(pid);
                                bool hidAny = false;
                                for (int j = 0; j < wins.Count; j++)
                                {
                                    if (IsWindowVisible(wins[j]) && !IsIconic(wins[j]))
                                    {
                                        ShowWindow(wins[j], SW_SHOWMINNOACTIVE);
                                        hidAny = true;
                                    }
                                }
                                if (hidAny)
                                {
                                    Emit(new Dictionary<string, object> { { "ev", "rehide" }, { "pid", pid } });
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
