using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace HedraBrowserWindows
{
    internal static class Program
    {
        private const int GWL_EXSTYLE = -20;
        private const int WS_EX_TOOLWINDOW = 0x00000080;
        private const uint WM_CLOSE = 0x0010;
        private const uint WM_SETTEXT = 0x000C;
        private const uint WM_COMMAND = 0x0111;
        private const uint BM_CLICK = 0x00F5;
        private const uint WM_KEYDOWN = 0x0100;
        private const uint WM_KEYUP = 0x0101;
        private const int VK_RETURN = 0x0D;
        private const int VK_ESCAPE = 0x1B;
        private const int SW_HIDE = 0;
        private const int SW_SHOWNORMAL = 1;
        private const int SW_SHOWMINNOACTIVE = 7;
        private const int SW_RESTORE = 9;
        private const int STARTF_USESHOWWINDOW = 0x00000001;
        private const int DWMWA_CLOAKED = 14;
        private const int IDOK = 1;
        private const int IDCANCEL = 2;

        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public int dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public int dwProcessId;
            public int dwThreadId;
        }

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowTextLength(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool BringWindowToTop(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

        [DllImport("user32.dll")]
        private static extern int GetWindowLong(IntPtr hWnd, int nIndex);

        [DllImport("user32.dll")]
        private static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

        [DllImport("user32.dll")]
        private static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, string lParam);

        [DllImport("user32.dll")]
        private static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern IntPtr GetDlgItem(IntPtr hDlg, int nIDDlgItem);

        [DllImport("user32.dll")]
        private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

        [DllImport("user32.dll")]
        private static extern bool AllowSetForegroundWindow(int dwProcessId);

        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentThreadId();

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcess(
            string lpApplicationName,
            StringBuilder lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFO lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("kernel32.dll")]
        private static extern bool CloseHandle(IntPtr hObject);

        [DllImport("dwmapi.dll")]
        private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
        private static readonly string[] BrowserTokens = new[]
        {
            "chrome", "chromium", "msedge", "edge", "firefox", "brave", "vivaldi", "opera", "arc", "yandex", "browser"
        };

        private static void Emit(Dictionary<string, object> payload)
        {
            Console.OutputEncoding = Encoding.UTF8;
            Console.WriteLine(Json.Serialize(payload));
        }

        private static bool IsBrowserProcessName(string name)
        {
            if (string.IsNullOrEmpty(name)) return false;
            string lower = name.ToLowerInvariant();
            for (int i = 0; i < BrowserTokens.Length; i++)
            {
                if (lower.Contains(BrowserTokens[i])) return true;
            }
            return false;
        }

        private static string GetTitle(IntPtr hWnd)
        {
            int len = GetWindowTextLength(hWnd);
            if (len <= 0) return "";
            StringBuilder sb = new StringBuilder(len + 1);
            GetWindowText(hWnd, sb, sb.Capacity);
            return sb.ToString();
        }

        private static string GetClass(IntPtr hWnd)
        {
            StringBuilder sb = new StringBuilder(128);
            GetClassName(hWnd, sb, sb.Capacity);
            return sb.ToString();
        }

        private static bool IsCloaked(IntPtr hWnd)
        {
            try
            {
                int cloaked = 0;
                int hr = DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out cloaked, Marshal.SizeOf(typeof(int)));
                return hr == 0 && cloaked != 0;
            }
            catch
            {
                return false;
            }
        }

        private static int GetFrontPid(out IntPtr frontHwnd)
        {
            frontHwnd = GetForegroundWindow();
            if (frontHwnd == IntPtr.Zero) return -1;
            uint pid;
            GetWindowThreadProcessId(frontHwnd, out pid);
            return (int)pid;
        }

        private static string GetProcessIconDataUri(string exePath, Dictionary<string, string> cache)
        {
            if (string.IsNullOrEmpty(exePath)) return "";
            string cached;
            if (cache.TryGetValue(exePath, out cached)) return cached;
            string result = "";
            try
            {
                if (File.Exists(exePath))
                {
                    using (Icon icon = Icon.ExtractAssociatedIcon(exePath))
                    {
                        if (icon != null)
                        {
                            using (Bitmap src = icon.ToBitmap())
                            using (Bitmap resized = new Bitmap(src, new Size(48, 48)))
                            using (MemoryStream ms = new MemoryStream())
                            {
                                resized.Save(ms, ImageFormat.Png);
                                result = "data:image/png;base64," + Convert.ToBase64String(ms.ToArray());
                            }
                        }
                    }
                }
            }
            catch { }
            cache[exePath] = result;
            return result;
        }

        private static List<IntPtr> GetTopLevelWindowsForPid(int targetPid, bool includeHidden)
        {
            List<IntPtr> list = new List<IntPtr>();
            EnumWindows(delegate (IntPtr hWnd, IntPtr lParam)
            {
                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                if ((int)pid != targetPid) return true;
                if (!includeHidden && !IsWindowVisible(hWnd) && !IsIconic(hWnd)) return true;
                int ex = GetWindowLong(hWnd, GWL_EXSTYLE);
                if ((ex & WS_EX_TOOLWINDOW) != 0) return true;
                IntPtr owner = GetWindow(hWnd, 4); // GW_OWNER
                if (owner != IntPtr.Zero) return true;
                list.Add(hWnd);
                return true;
            }, IntPtr.Zero);
            return list;
        }

        private static bool ActivateWindow(IntPtr hWnd)
        {
            if (hWnd == IntPtr.Zero) return false;
            try
            {
                if (IsIconic(hWnd) || !IsWindowVisible(hWnd))
                {
                    ShowWindow(hWnd, SW_RESTORE);
                }
                else
                {
                    ShowWindow(hWnd, SW_SHOWNORMAL);
                }
                AllowSetForegroundWindow(-1);
                IntPtr fg = GetForegroundWindow();
                uint fgPid;
                uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
                uint curThread = GetCurrentThreadId();
                uint targetPid;
                uint targetThread = GetWindowThreadProcessId(hWnd, out targetPid);

                bool attachedFg = fgThread != 0 && fgThread != curThread && AttachThreadInput(curThread, fgThread, true);
                bool attachedTarget = targetThread != 0 && targetThread != curThread && AttachThreadInput(curThread, targetThread, true);
                try
                {
                    BringWindowToTop(hWnd);
                    SetForegroundWindow(hWnd);
                }
                finally
                {
                    if (attachedTarget) AttachThreadInput(curThread, targetThread, false);
                    if (attachedFg) AttachThreadInput(curThread, fgThread, false);
                }
                return true;
            }
            catch
            {
                return false;
            }
        }

        private static string QuoteArg(string arg)
        {
            if (string.IsNullOrEmpty(arg)) return "\"\"";
            bool needsQuotes = false;
            for (int i = 0; i < arg.Length; i++)
            {
                char c = arg[i];
                if (c == ' ' || c == '\t' || c == '"')
                {
                    needsQuotes = true;
                    break;
                }
            }
            if (!needsQuotes) return arg;
            StringBuilder sb = new StringBuilder();
            sb.Append('"');
            int backslashes = 0;
            for (int i = 0; i < arg.Length; i++)
            {
                char c = arg[i];
                if (c == '\\')
                {
                    backslashes++;
                }
                else if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0)
                    {
                        sb.Append('\\', backslashes);
                        backslashes = 0;
                    }
                    sb.Append(c);
                }
            }
            if (backslashes > 0) sb.Append('\\', backslashes * 2);
            sb.Append('"');
            return sb.ToString();
        }

        private static int HandleLaunchBackground(string exePath, string argsJson)
        {
            try
            {
                string[] launchArgs = Json.Deserialize<string[]>(argsJson);
                if (launchArgs == null) launchArgs = new string[0];
                StringBuilder cmd = new StringBuilder();
                cmd.Append(QuoteArg(exePath));
                for (int i = 0; i < launchArgs.Length; i++)
                {
                    cmd.Append(' ');
                    cmd.Append(QuoteArg(launchArgs[i]));
                }
                STARTUPINFO si = new STARTUPINFO();
                si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
                si.dwFlags = STARTF_USESHOWWINDOW;
                si.wShowWindow = SW_SHOWMINNOACTIVE;
                PROCESS_INFORMATION pi;
                bool ok = CreateProcess(
                    exePath,
                    cmd,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    false,
                    0,
                    IntPtr.Zero,
                    null,
                    ref si,
                    out pi);
                if (!ok)
                {
                    int err = Marshal.GetLastWin32Error();
                    Emit(new Dictionary<string, object> { { "error", string.Format("Chrome 后台启动失败 (Win32 {0})", err) } });
                    return 1;
                }
                int pid = pi.dwProcessId;
                CloseHandle(pi.hThread);
                CloseHandle(pi.hProcess);
                Emit(new Dictionary<string, object> { { "pid", pid } });
                return 0;
            }
            catch (Exception ex)
            {
                Emit(new Dictionary<string, object> { { "error", ex.Message } });
                return 1;
            }
        }

        private static IntPtr FindDialogForPid(int targetPid)
        {
            IntPtr found = IntPtr.Zero;
            EnumWindows(delegate (IntPtr hWnd, IntPtr lParam)
            {
                if (!IsWindowVisible(hWnd)) return true;
                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                if ((int)pid != targetPid) return true;
                string cls = GetClass(hWnd);
                if (cls == "#32770")
                {
                    found = hWnd;
                    return false;
                }
                return true;
            }, IntPtr.Zero);
            return found;
        }

        private static IntPtr FindFolderEditInDialog(IntPtr dlg)
        {
            IntPtr best = IntPtr.Zero;
            EnumChildWindows(dlg, delegate (IntPtr child, IntPtr lParam)
            {
                if (!IsWindowVisible(child)) return true;
                string cls = GetClass(child);
                if (string.Equals(cls, "Edit", StringComparison.OrdinalIgnoreCase))
                {
                    best = child;
                }
                return true;
            }, IntPtr.Zero);
            return best;
        }

        private static int HandleConfirmFolderDialog(int targetPid, string folderPath, bool directConfirm)
        {
            IntPtr dlg = IntPtr.Zero;
            DateTime deadline = DateTime.UtcNow.AddSeconds(8);
            while (DateTime.UtcNow < deadline)
            {
                dlg = FindDialogForPid(targetPid);
                if (dlg != IntPtr.Zero) break;
                Thread.Sleep(100);
            }
            if (dlg == IntPtr.Zero)
            {
                Emit(new Dictionary<string, object> { { "error", "未检测到扩展目录选择弹窗" } });
                return 0;
            }

            ActivateWindow(dlg);
            Thread.Sleep(120);

            if (!directConfirm && !string.IsNullOrEmpty(folderPath))
            {
                IntPtr edit = FindFolderEditInDialog(dlg);
                if (edit != IntPtr.Zero)
                {
                    SendMessage(edit, WM_SETTEXT, IntPtr.Zero, folderPath);
                    Thread.Sleep(120);
                }
            }

            // 点击确定 / 选择文件夹按钮（部分系统第一次会跳转到目录，第二次完成选择）
            for (int step = 0; step < 3; step++)
            {
                if (!IsWindowVisible(dlg)) break;
                IntPtr okBtn = GetDlgItem(dlg, IDOK);
                if (okBtn != IntPtr.Zero && IsWindowVisible(okBtn))
                {
                    SendMessage(okBtn, BM_CLICK, IntPtr.Zero, IntPtr.Zero);
                }
                else
                {
                    PostMessage(dlg, WM_KEYDOWN, new IntPtr(VK_RETURN), IntPtr.Zero);
                    PostMessage(dlg, WM_KEYUP, new IntPtr(VK_RETURN), IntPtr.Zero);
                }
                Thread.Sleep(350);
            }

            DateTime closeDeadline = DateTime.UtcNow.AddSeconds(4);
            while (DateTime.UtcNow < closeDeadline && IsWindowVisible(dlg))
            {
                Thread.Sleep(120);
            }

            if (IsWindowVisible(dlg))
            {
                Emit(new Dictionary<string, object> { { "error", "扩展目录选择弹窗未关闭，请检查目标目录是否存在" } });
                return 0;
            }
            Emit(new Dictionary<string, object> { { "ok", true } });
            return 0;
        }

        private static int HandleDismissDialog(int targetPid)
        {
            IntPtr dlg = FindDialogForPid(targetPid);
            if (dlg != IntPtr.Zero)
            {
                PostMessage(dlg, WM_COMMAND, new IntPtr(IDCANCEL), IntPtr.Zero);
                PostMessage(dlg, WM_KEYDOWN, new IntPtr(VK_ESCAPE), IntPtr.Zero);
                PostMessage(dlg, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
            }
            Emit(new Dictionary<string, object> { { "ok", true } });
            return 0;
        }

        private static int Main(string[] args)
        {
            string cmd = args.Length > 0 ? args[0] : "list";
            IntPtr frontHwnd;
            int frontPid = GetFrontPid(out frontHwnd);

            if (cmd == "permission")
            {
                Emit(new Dictionary<string, object> { { "trusted", true } });
                return 0;
            }

            if (cmd == "capture-startup-focus")
            {
                double unixSec = (DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalSeconds;
                Emit(new Dictionary<string, object> { { "pid", frontPid }, { "capturedAt", unixSec } });
                return 0;
            }

            if (cmd == "front-process")
            {
                Emit(new Dictionary<string, object> { { "pid", frontPid } });
                return 0;
            }

            if (cmd == "launch-background")
            {
                if (args.Length < 3)
                {
                    Emit(new Dictionary<string, object> { { "error", "后台启动参数无效" } });
                    return 1;
                }
                return HandleLaunchBackground(args[1], args[2]);
            }

            if (cmd == "confirm-folder-dialog")
            {
                int pid;
                if (args.Length < 2 || !int.TryParse(args[1], out pid) || pid <= 0)
                {
                    Emit(new Dictionary<string, object> { { "error", "参数无效" } });
                    return 0;
                }
                string folder = args.Length > 2 ? args[2] : "";
                bool direct = args.Length > 3 && (args[3] == "1" || string.Equals(args[3], "true", StringComparison.OrdinalIgnoreCase));
                return HandleConfirmFolderDialog(pid, folder, direct);
            }

            if (cmd == "dismiss-dialog")
            {
                int pid;
                if (args.Length > 1 && int.TryParse(args[1], out pid) && pid > 0)
                {
                    return HandleDismissDialog(pid);
                }
                Emit(new Dictionary<string, object> { { "ok", true } });
                return 0;
            }

            if (cmd == "quit-app")
            {
                int pid;
                if (args.Length < 2 || !int.TryParse(args[1], out pid) || pid <= 0)
                {
                    Emit(new Dictionary<string, object> { { "error", "这个浏览器已关闭，请刷新列表。" } });
                    return 0;
                }
                List<IntPtr> wins = GetTopLevelWindowsForPid(pid, true);
                if (wins.Count == 0)
                {
                    Emit(new Dictionary<string, object> { { "error", "这个浏览器已关闭，请刷新列表。" } });
                    return 0;
                }
                for (int i = 0; i < wins.Count; i++)
                {
                    PostMessage(wins[i], WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                }
                Emit(new Dictionary<string, object> { { "ok", true } });
                return 0;
            }

            if (cmd == "activate-app")
            {
                int pid;
                if (args.Length < 2 || !int.TryParse(args[1], out pid) || pid <= 0)
                {
                    Emit(new Dictionary<string, object> { { "error", "这个浏览器已关闭，请刷新列表。" } });
                    return 0;
                }
                List<IntPtr> wins = GetTopLevelWindowsForPid(pid, true);
                if (wins.Count == 0)
                {
                    Emit(new Dictionary<string, object> { { "error", "这个浏览器已关闭，请刷新列表。" } });
                    return 0;
                }
                bool ok = false;
                for (int i = 0; i < wins.Count; i++)
                {
                    if (ActivateWindow(wins[i])) ok = true;
                }
                Emit(ok
                    ? new Dictionary<string, object> { { "ok", true } }
                    : new Dictionary<string, object> { { "error", "浏览器未能激活，请稍后重试。" } });
                return 0;
            }

            if (cmd == "activate")
            {
                if (args.Length < 2)
                {
                    Emit(new Dictionary<string, object> { { "error", "窗口参数无效。" } });
                    return 0;
                }
                string[] parts = args[1].Split(':');
                int pid = 0;
                long hwndVal = 0;
                if (parts.Length >= 1) int.TryParse(parts[0], out pid);
                if (parts.Length >= 2) long.TryParse(parts[1], out hwndVal);
                bool ok = false;
                if (hwndVal != 0)
                {
                    ok = ActivateWindow(new IntPtr(hwndVal));
                }
                else if (pid > 0)
                {
                    List<IntPtr> wins = GetTopLevelWindowsForPid(pid, true);
                    if (wins.Count > 0) ok = ActivateWindow(wins[0]);
                }
                Emit(ok
                    ? new Dictionary<string, object> { { "ok", true } }
                    : new Dictionary<string, object> { { "error", "窗口已关闭或无法识别，请刷新列表。" } });
                return 0;
            }

            if (cmd == "close")
            {
                List<string> requested = new List<string>();
                List<string> failed = new List<string>();
                for (int i = 1; i < args.Length; i++)
                {
                    string key = args[i];
                    string[] parts = key.Split(':');
                    int pid = 0;
                    long hwndVal = 0;
                    if (parts.Length >= 1) int.TryParse(parts[0], out pid);
                    if (parts.Length >= 2) long.TryParse(parts[1], out hwndVal);
                    bool posted = false;
                    if (hwndVal != 0)
                    {
                        posted = PostMessage(new IntPtr(hwndVal), WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                    }
                    else if (pid > 0)
                    {
                        List<IntPtr> wins = GetTopLevelWindowsForPid(pid, true);
                        for (int j = 0; j < wins.Count; j++)
                        {
                            if (PostMessage(wins[j], WM_CLOSE, IntPtr.Zero, IntPtr.Zero)) posted = true;
                        }
                    }
                    if (posted) requested.Add(key);
                    else failed.Add(key);
                }
                Emit(new Dictionary<string, object> { { "requested", requested }, { "failed", failed } });
                return 0;
            }

            // 默认 list：枚举所有浏览器窗口
            Dictionary<int, Process> procMap = new Dictionary<int, Process>();
            Dictionary<string, string> iconCache = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            Process[] allProcs = Process.GetProcesses();
            for (int i = 0; i < allProcs.Length; i++)
            {
                Process p = allProcs[i];
                try
                {
                    if (IsBrowserProcessName(p.ProcessName))
                    {
                        procMap[p.Id] = p;
                    }
                }
                catch { }
            }

            List<Dictionary<string, object>> rows = new List<Dictionary<string, object>>();
            EnumWindows(delegate (IntPtr hWnd, IntPtr lParam)
            {
                uint upid;
                GetWindowThreadProcessId(hWnd, out upid);
                int pid = (int)upid;
                Process proc;
                if (!procMap.TryGetValue(pid, out proc)) return true;

                bool visible = IsWindowVisible(hWnd);
                bool iconic = IsIconic(hWnd);
                if (!visible && !iconic) return true;
                if (IsCloaked(hWnd)) return true;

                int exStyle = GetWindowLong(hWnd, GWL_EXSTYLE);
                if ((exStyle & WS_EX_TOOLWINDOW) != 0) return true;
                if (GetWindow(hWnd, 4) != IntPtr.Zero) return true; // skip owned popup windows

                string title = GetTitle(hWnd);
                if (!iconic)
                {
                    RECT r;
                    if (!GetWindowRect(hWnd, out r)) return true;
                    int width = r.Right - r.Left;
                    int height = r.Bottom - r.Top;
                    if (width <= 150 || height <= 120) return true;
                }
                if (string.IsNullOrEmpty(title) && !iconic) return true;

                string exePath = "";
                try { exePath = proc.MainModule != null ? proc.MainModule.FileName : ""; } catch { }
                string icon = GetProcessIconDataUri(exePath, iconCache);
                long hwndNum = hWnd.ToInt64();
                string key = string.Format("{0}:{1}", pid, hwndNum);

                rows.Add(new Dictionary<string, object>
                {
                    { "id", key },
                    { "pid", pid },
                    { "windowId", hwndNum },
                    { "name", proc.ProcessName },
                    { "title", title },
                    { "icon", icon },
                    { "active", hWnd == frontHwnd }
                });
                return true;
            }, IntPtr.Zero);

            Emit(new Dictionary<string, object>
            {
                { "trusted", true },
                { "frontPid", frontPid },
                { "windows", rows }
            });
            return 0;
        }
    }
}
