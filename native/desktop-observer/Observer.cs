// Desktop Observer — Phase 0.1 全屏保护策略 B 的分层工程检测数据源。
//
// 该进程只做只读采样：向 Main 报告 SHQueryUserNotificationState、前台窗口几何与 DWM 属性、
// 显示器/工作区/DPI、以及 DWM 进程工作集。它不做任何策略判断，隐藏/显示放行完全由
// electron/main/safety/*.ts 的 fail-closed 状态机决定。
//
// 协议（UTF-8 无 BOM，行分隔 JSON，单行最多 8 KiB）：
//   stdin  : {"v":1,"type":"init","own":["0x1a2b"]}  必须首行，own 为本进程需要排除的自有窗口
//            {"v":1,"type":"poll","seq":1}
// 光标与点击测试指令仅编译到 input-fixture.exe，不进入发布版。
//            {"v":1,"type":"stop"}
//   stdout : {"v":1,"type":"ready","pid":123,"dpiAware":2}
//            {"v":1,"type":"sample","seq":1,...}
//            {"v":1,"type":"bye"}
//            {"v":1,"type":"error","seq":2,"code":"poll-failed"}
//
// 采样失败时返回 ok=false 与固定 code，绝不编造安全结论。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

internal static class Observer
{
    private const int MaxLineBytes = 8192;
    private static readonly CultureInfo Inv = CultureInfo.InvariantCulture;
    private static readonly HashSet<string> OwnWindows = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    private static TextReader _in;
    private static Stream _out;
    private static int _dpiAware;
    private static readonly List<IntPtr> Fonts = new List<IntPtr>();

    private static int Main()
    {
        try
        {
            Console.OutputEncoding = new UTF8Encoding(false, true);
            _in = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false, true));
            _out = Console.OpenStandardOutput();
            _dpiAware = EnablePerMonitorV2();

            string first = ReadLine();
            if (first == null || !TryInit(first))
            {
                TryWrite("{\"v\":1,\"type\":\"error\",\"seq\":0,\"code\":\"init-required\"}");
                return 2;
            }
            if (!TryWrite("{\"v\":1,\"type\":\"ready\",\"pid\":" + Process.GetCurrentProcess().Id.ToString(Inv)
                + ",\"dpiAware\":" + _dpiAware.ToString(Inv) + "}")) return 3;

            string line;
            while ((line = ReadLine()) != null)
            {
                if (line.Length == 0) continue;
                string type = Field(line, "type");
                if (type == "poll")
                {
                    int seq = (int)Number(line, "seq", -1);
                    if (seq < 0 || seq > 2147483647) { TryWrite(ErrorFrame(seq < 0 ? 0 : seq, "bad-seq")); continue; }
                    if (!TryWrite(Sample(seq))) return 4;
                }
#if INPUT_FIXTURE
                else if (type == "cursor")
                {
                    int seq = (int)Number(line, "seq", -1);
                    bool moved = SetCursorPos((int)Number(line, "x", -1), (int)Number(line, "y", -1));
                    TryWrite("{\"v\":1,\"type\":\"cursor\",\"seq\":" + seq.ToString(Inv)
                        + ",\"ok\":" + (moved ? "true" : "false") + "}");
                }
                else if (type == "windowAt")
                {
                    // 原生命中核验：这个屏幕点上 Windows 会把鼠标消息投给哪个窗口。
                    // 若返回的不是桌宠窗口，说明透明区确实"穿透"，点击不会被吞掉。
                    int seq = (int)Number(line, "seq", -1);
                    int pointX = (int)Number(line, "x", -1);
                    int pointY = (int)Number(line, "y", -1);
                    POINT point = new POINT();
                    point.X = pointX;
                    point.Y = pointY;
                    IntPtr target = WindowFromPoint(point);
                    long targetHandle = target == IntPtr.Zero ? 0 : target.ToInt64();
                    int targetPid = OwnerPid(target);
                    string targetClass = target == IntPtr.Zero ? "" : ClassName(target);
                    // WindowFromPoint 会返回子窗口（如 Chrome_RenderWidgetHostHWND），
                    // 归属判定必须回到顶层窗口，否则会误判成"不是自己的窗口"。
                    IntPtr root = target == IntPtr.Zero ? IntPtr.Zero : GetAncestor(target, 2);
                    int rootPid = OwnerPid(root);
                    long rootHandle = root == IntPtr.Zero ? 0 : root.ToInt64();
                    TryWrite("{\"v\":1,\"type\":\"windowAt\",\"seq\":" + seq.ToString(Inv)
                        + ",\"hwnd\":\"0x" + targetHandle.ToString("x", Inv) + "\",\"pid\":" + targetPid.ToString(Inv)
                        + ",\"class\":\"" + Escape(targetClass) + "\""
                        + ",\"rootHwnd\":\"0x" + rootHandle.ToString("x", Inv) + "\",\"rootPid\":" + rootPid.ToString(Inv)
                        + ",\"rootClass\":\"" + Escape(root == IntPtr.Zero ? "" : ClassName(root)) + "\""
                        + ",\"selfPid\":" + Process.GetCurrentProcess().Id.ToString(Inv) + "}");
                }
                else if (type == "nudge")
                {
                    // 验收夹具：发送 1px 相对鼠标移动（SendInput），只用于重置 GetLastInputInfo 的
                    // 系统空闲计时，不点击、不按键、不向目标窗口提交任何意图。
                    int seq = (int)Number(line, "seq", -1);
                    int dx = (int)Number(line, "dx", 1);
                    int dy = (int)Number(line, "dy", 0);
                    if (dx == 0 && dy == 0) dx = 1;
                    if (dx < -10 || dx > 10 || dy < -10 || dy > 10)
                    {
                        TryWrite(ErrorFrame(seq, "bad-delta"));
                        continue;
                    }
                    INPUT input = new INPUT();
                    input.type = 0;
                    input.mi = new MOUSEINPUT();
                    input.mi.dx = dx;
                    input.mi.dy = dy;
                    input.mi.mouseData = 0;
                    input.mi.dwFlags = 0x0001;
                    input.mi.time = 0;
                    input.mi.dwExtraInfo = IntPtr.Zero;
                    uint sent = SendInput(1, new INPUT[] { input }, Marshal.SizeOf(typeof(INPUT)));
                    TryWrite("{\"v\":1,\"type\":\"nudge\",\"seq\":" + seq.ToString(Inv)
                        + ",\"ok\":" + (sent == 1 ? "true" : "false") + "}");
                }
                else if (type == "button")
                {
                    // 只用于桌宠实体区的受控点击；透明区一律只用 windowAt 核验，绝不盲点击。
                    int seq = (int)Number(line, "seq", -1);
                    string action = Field(line, "action");
                    bool right = action.StartsWith("r", StringComparison.Ordinal);
                    bool down = action.EndsWith("down", StringComparison.Ordinal);
                    POINT cursor;
                    if (down && (!GetCursorPos(out cursor) || OwnerPid(GetAncestor(WindowFromPoint(cursor), 2)) != Number(line, "pid", -1)))
                    {
                        TryWrite(ErrorFrame(seq, "target-changed"));
                        continue;
                    }
                    INPUT input = new INPUT();
                    input.type = 0;
                    input.mi = new MOUSEINPUT();
                    input.mi.dx = 0;
                    input.mi.dy = 0;
                    input.mi.mouseData = 0;
                    input.mi.dwFlags = right
                        ? (down ? (uint)0x0008 : (uint)0x0010)
                        : (down ? (uint)0x0002 : (uint)0x0004);
                    input.mi.time = 0;
                    input.mi.dwExtraInfo = IntPtr.Zero;
                    uint sent = SendInput(1, new INPUT[] { input }, Marshal.SizeOf(typeof(INPUT)));
                    TryWrite("{\"v\":1,\"type\":\"button\",\"seq\":" + seq.ToString(Inv)
                        + ",\"ok\":" + (sent == 1 ? "true" : "false") + ",\"action\":\"" + Escape(action) + "\"}");
                }
#endif
                else if (type == "stop")
                {
                    TryWrite("{\"v\":1,\"type\":\"bye\"}");
                    return 0;
                }
                else
                {
                    TryWrite(ErrorFrame((int)Number(line, "seq", 0), "unknown-type"));
                }
            }
            return 0;
        }
        catch (Exception)
        {
            TryWrite("{\"v\":1,\"type\":\"error\",\"seq\":0,\"code\":\"fatal\"}");
            return 5;
        }
        finally
        {
            for (int i = 0; i < Fonts.Count; i++) { }
        }
    }

    private static string ReadLine()
    {
        string line = _in.ReadLine();
        if (line != null && Encoding.UTF8.GetByteCount(line) > MaxLineBytes) return "{\"v\":1,\"type\":\"invalid\"}";
        return line;
    }

    private static bool TryInit(string line)
    {
        if (Field(line, "type") != "init" || Number(line, "v", 0) != 1) return false;
        int start = line.IndexOf("\"own\"", StringComparison.Ordinal);
        if (start < 0) return true;
        string raw = Field(line, "own");
        foreach (string part in raw.Split(','))
        {
            string value = part.Trim().Trim('"');
            if (value.Length == 0) continue;
            if (value.StartsWith("0x", StringComparison.OrdinalIgnoreCase)) value = value.Substring(2);
            long handle;
            if (long.TryParse(value, NumberStyles.HexNumber, Inv, out handle) && handle != 0)
            {
                OwnWindows.Add("0x" + handle.ToString("x", Inv));
            }
        }
        return true;
    }

    private static string Sample(int seq)
    {
        var sb = new StringBuilder(2048);
        int quns = -1;
        bool qunsOk = QueryNotificationState(out quns);
        string layout = "";
        string screensJson = "[]";
        int screenCount = -1;
        bool screensOk = CollectMonitors(out screensJson, out layout, out screenCount);

        string fgJson = "null";
        bool fgOk = false;
        string fgClass = "";
        string fgExe = "";
        bool fgFullscreen = false;
        int fgPid = 0;
        long fgHandle = 0;
        try
        {
            fgOk = CollectForeground(out fgJson, out fgClass, out fgExe, out fgFullscreen, out fgPid, out fgHandle);
        }
        catch (Exception)
        {
            fgOk = false;
        }

        long dwmWorkingSet = ReadDwmWorkingSet();
        long selfWs = -1;
        long selfPriv = -1;
        ReadSelfMemory(out selfWs, out selfPriv);

        bool ok = qunsOk && screensOk && fgOk;
        string reason = "";
        if (!qunsOk) reason = "quns";
        else if (!screensOk) reason = "screens";
        else if (!fgOk) reason = "foreground";

        sb.Append("{\"v\":1,\"type\":\"sample\",\"seq\":").Append(seq.ToString(Inv));
        sb.Append(",\"t\":").Append(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString(Inv));
        sb.Append(",\"ok\":").Append(ok ? "true" : "false");
        if (!ok) sb.Append(",\"reason\":\"").Append(reason).Append('"');
        sb.Append(",\"quns\":").Append(quns.ToString(Inv));
        sb.Append(",\"layout\":\"").Append(layout).Append('"');
        sb.Append(",\"screenCount\":").Append(screenCount.ToString(Inv));
        sb.Append(",\"screens\":").Append(screensJson);
        sb.Append(",\"fg\":").Append(fgJson);
        sb.Append(",\"fgFullscreen\":").Append(fgFullscreen ? "true" : "false");
        sb.Append(",\"fgClass\":\"").Append(Escape(fgClass)).Append('"');
        sb.Append(",\"fgExe\":\"").Append(Escape(fgExe)).Append('"');
        sb.Append(",\"fgPid\":").Append(fgPid.ToString(Inv));
        sb.Append(",\"fgHandle\":\"0x").Append(fgHandle.ToString("x", Inv)).Append('"');
        sb.Append(",\"dwmWorkingSet\":").Append(dwmWorkingSet.ToString(Inv));
        sb.Append(",\"selfWorkingSet\":").Append(selfWs.ToString(Inv));
        sb.Append(",\"selfPrivateBytes\":").Append(selfPriv.ToString(Inv));
        sb.Append('}');
        return sb.ToString();
    }

    private static int OwnerPid(IntPtr hwnd)
    {
        uint pid;
        if (hwnd == IntPtr.Zero || GetWindowThreadProcessId(hwnd, out pid) == 0) return 0;
        return (int)pid;
    }

    private static bool CollectForeground(out string json, out string className, out string exePath,
        out bool fullscreen, out int pid, out long handle)
    {
        json = "null"; className = ""; exePath = ""; fullscreen = false; pid = 0; handle = 0;
        IntPtr hwnd = GetForegroundWindow();
        if (hwnd == IntPtr.Zero) { json = "null"; return true; }
        handle = hwnd.ToInt64();
        pid = OwnerPid(hwnd);
        if (pid <= 0) return false;
        className = ClassName(hwnd);
        exePath = ProcessPath(pid);

        RECT rect, frame;
        bool rectOk = GetWindowRect(hwnd, out rect);
        bool frameOk = DwmGetWindowAttribute(hwnd, DwmwaExtendedFrameBounds, out frame, Marshal.SizeOf(typeof(RECT))) == 0;
        if (!frameOk) frame = rect;
        int cloaked = 0;
        DwmGetWindowAttribute(hwnd, DwmwaCloaked, out cloaked, sizeof(int));
        bool visible = IsWindowVisible(hwnd);
        bool iconic = IsIconic(hwnd);

        IntPtr monitor = MonitorFromWindow(hwnd, MonitorDefaultToNearest);
        MONITORINFO mi = new MONITORINFO();
        mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
        bool monitorOk = GetMonitorInfo(monitor, ref mi);

        bool own = OwnWindows.Contains("0x" + handle.ToString("x", Inv));
        bool shell = string.Equals(Path.GetFileName(exePath ?? ""), "explorer.exe", StringComparison.OrdinalIgnoreCase);
        string shellClass = className ?? "";
        if (shellClass == "Progman" || shellClass == "WorkerW" || shellClass == "Shell_TrayWnd"
            || shellClass == "Shell_SecondaryTrayWnd" || shellClass == "MultitaskingViewFrame")
        {
            shell = true;
        }

        long style = GetWindowLongPtr(hwnd, GwlStyle).ToInt64();
        bool hasCaption = (style & WsCaption) != 0;
        bool maximized = IsZoomed(hwnd);

        if (monitorOk && visible && !iconic && !own && !shell && cloaked == 0)
        {
            RECT m = mi.rcMonitor;
            fullscreen = Covering(frame, m) || (!hasCaption && Covering(rect, m));
        }

        var sb = new StringBuilder(512);
        sb.Append("{\"hwnd\":\"0x").Append(handle.ToString("x", Inv)).Append('"');
        sb.Append(",\"pid\":").Append(pid.ToString(Inv));
        sb.Append(",\"class\":\"").Append(Escape(className)).Append('"');
        sb.Append(",\"exe\":\"").Append(Escape(exePath)).Append('"');
        sb.Append(",\"visible\":").Append(visible ? "true" : "false");
        sb.Append(",\"iconic\":").Append(iconic ? "true" : "false");
        sb.Append(",\"maximized\":").Append(maximized ? "true" : "false");
        sb.Append(",\"caption\":").Append(hasCaption ? "true" : "false");
        sb.Append(",\"cloaked\":").Append(cloaked.ToString(Inv));
        sb.Append(",\"own\":").Append(own ? "true" : "false");
        sb.Append(",\"shell\":").Append(shell ? "true" : "false");
        sb.Append(",\"fullscreen\":").Append(fullscreen ? "true" : "false");
        sb.Append(",\"rect\":").Append(RectJson(rect, rectOk));
        sb.Append(",\"frame\":").Append(RectJson(frame, frameOk || rectOk));
        sb.Append(",\"monitor\":").Append(monitorOk ? RectJson(mi.rcMonitor, true) : "null");
        sb.Append('}');
        json = sb.ToString();
        return true;
    }

    private static string RectJson(RECT r, bool ok)
    {
        if (!ok) return "null";
        return "[" + r.Left.ToString(Inv) + "," + r.Top.ToString(Inv) + "," + r.Right.ToString(Inv) + "," + r.Bottom.ToString(Inv) + "]";
    }

    private static bool Covering(RECT window, RECT monitor)
    {
        const int Tolerance = 1;
        return window.Left <= monitor.Left + Tolerance && window.Top <= monitor.Top + Tolerance
            && window.Right >= monitor.Right - Tolerance && window.Bottom >= monitor.Bottom - Tolerance;
    }

    private static bool CollectMonitors(out string json, out string layout, out int count)
    {
        json = "[]"; layout = ""; count = -1;
        var list = new List<string>();
        var hashInput = new StringBuilder();
        bool failed = false;
        try
        {
            MonitorEnumProc proc = delegate(IntPtr hMonitor, IntPtr hdc, ref RECT rect, IntPtr data)
            {
                MONITORINFOEX mi = new MONITORINFOEX();
                mi.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
                if (!GetMonitorInfoEx(hMonitor, ref mi)) { failed = true; return false; }
                uint dpiX, dpiY;
                int dpi = 96;
                try
                {
                    if (GetDpiForMonitor(hMonitor, 0, out dpiX, out dpiY) == 0) dpi = (int)dpiX;
                }
                catch (Exception) { dpi = 96; }
                string name = mi.szDevice ?? "";
                bool primary = (mi.dwFlags & 1) != 0;
                var sb = new StringBuilder(256);
                sb.Append("{\"name\":\"").Append(Escape(name)).Append('"');
                sb.Append(",\"x\":").Append(mi.rcMonitor.Left.ToString(Inv));
                sb.Append(",\"y\":").Append(mi.rcMonitor.Top.ToString(Inv));
                sb.Append(",\"w\":").Append((mi.rcMonitor.Right - mi.rcMonitor.Left).ToString(Inv));
                sb.Append(",\"h\":").Append((mi.rcMonitor.Bottom - mi.rcMonitor.Top).ToString(Inv));
                sb.Append(",\"wx\":").Append(mi.rcWork.Left.ToString(Inv));
                sb.Append(",\"wy\":").Append(mi.rcWork.Top.ToString(Inv));
                sb.Append(",\"ww\":").Append((mi.rcWork.Right - mi.rcWork.Left).ToString(Inv));
                sb.Append(",\"wh\":").Append((mi.rcWork.Bottom - mi.rcWork.Top).ToString(Inv));
                sb.Append(",\"dpi\":").Append(dpi.ToString(Inv));
                sb.Append(",\"primary\":").Append(primary ? "true" : "false");
                sb.Append('}');
                list.Add(sb.ToString());
                hashInput.Append(name).Append('|').Append(mi.rcMonitor.Left).Append('|').Append(mi.rcMonitor.Top)
                    .Append('|').Append(mi.rcMonitor.Right).Append('|').Append(mi.rcMonitor.Bottom).Append('|')
                    .Append(mi.rcWork.Left).Append('|').Append(mi.rcWork.Top).Append('|').Append(mi.rcWork.Right)
                    .Append('|').Append(mi.rcWork.Bottom).Append('|').Append(dpi).Append('\n');
                return true;
            };
            if (!EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, proc, IntPtr.Zero) || failed)
            {
                return false;
            }
        }
        catch (Exception)
        {
            return false;
        }
        if (list.Count == 0) return false;
        list.Sort(StringComparer.Ordinal);
        count = list.Count;
        json = "[" + string.Join(",", list.ToArray()) + "]";
        layout = Hash(hashInput.ToString());
        return true;
    }

    private static int s_memCounter = 0;
    private static long s_cachedDwmWs = -1;
    private static long s_cachedSelfWs = -1;
    private static long s_cachedSelfPriv = -1;

    private static void ReadSelfMemory(out long workingSet, out long privateBytes)
    {
        if (s_memCounter % 4 == 1 || s_cachedSelfWs < 0)
        {
            try
            {
                using (Process cur = Process.GetCurrentProcess())
                {
                    s_cachedSelfWs = cur.WorkingSet64;
                    s_cachedSelfPriv = cur.PrivateMemorySize64;
                }
            }
            catch (Exception) { }
        }
        workingSet = s_cachedSelfWs;
        privateBytes = s_cachedSelfPriv;
    }

    private static long ReadDwmWorkingSet()
    {
        s_memCounter++;
        if (s_memCounter % 4 != 1 && s_cachedDwmWs >= 0) return s_cachedDwmWs;
        try
        {
            Process[] all = Process.GetProcessesByName("dwm");
            long total = 0;
            foreach (Process p in all)
            {
                try { total += p.WorkingSet64; } catch (Exception) { }
                finally { p.Dispose(); }
            }
            s_cachedDwmWs = total;
            return total;
        }
        catch (Exception)
        {
            return -1;
        }
    }

    private static bool QueryNotificationState(out int state)
    {
        state = -1;
        try
        {
            int value;
            int hr = SHQueryUserNotificationState(out value);
            if (hr != 0) return false;
            state = value;
            return true;
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static int EnablePerMonitorV2()
    {
        try
        {
            if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return 2;
        }
        catch (Exception) { }
        try
        {
            if (SetProcessDpiAwarenessContext(new IntPtr(-3))) return 1;
        }
        catch (Exception) { }
        return 0;
    }

    private static string ClassName(IntPtr hwnd)
    {
        var buffer = new StringBuilder(256);
        int n = GetClassName(hwnd, buffer, buffer.Capacity);
        return n > 0 ? buffer.ToString(0, n) : "";
    }

    private static string ProcessPath(int pid)
    {
        if (pid <= 0) return "";
        IntPtr process = OpenProcess(0x1000, false, pid);
        if (process == IntPtr.Zero) return "";
        try
        {
            var buffer = new StringBuilder(1024);
            int size = buffer.Capacity;
            if (!QueryFullProcessImageName(process, 0, buffer, ref size)) return "";
            return buffer.ToString(0, size);
        }
        finally
        {
            CloseHandle(process);
        }
    }

    private static string Hash(string text)
    {
        using (SHA256 sha = SHA256.Create())
        {
            byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(text));
            var sb = new StringBuilder(16);
            for (int i = 0; i < 8; i++) sb.Append(hash[i].ToString("x2", Inv));
            return sb.ToString();
        }
    }

    private static string ErrorFrame(int seq, string code)
    {
        return "{\"v\":1,\"type\":\"error\",\"seq\":" + seq.ToString(Inv) + ",\"code\":\"" + code + "\"}";
    }

    private static bool TryWrite(string line)
    {
        try
        {
            byte[] bytes = Encoding.UTF8.GetBytes(line + "\n");
            _out.Write(bytes, 0, bytes.Length);
            _out.Flush();
            return true;
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static string Escape(string value)
    {
        if (string.IsNullOrEmpty(value)) return "";
        var sb = new StringBuilder(value.Length + 8);
        foreach (char c in value)
        {
            if (c == '"' || c == '\\') sb.Append('\\').Append(c);
            else if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4", Inv));
            else sb.Append(c);
        }
        return sb.ToString();
    }

    // 极简按键取值：协议帧由 Main 端生成，这里只需要取回 a small set of scalar fields。
    private static string Field(string line, string key)
    {
        string needle = "\"" + key + "\":";
        int at = line.IndexOf(needle, StringComparison.Ordinal);
        if (at < 0) return "";
        int i = at + needle.Length;
        while (i < line.Length && line[i] == ' ') i++;
        if (i >= line.Length) return "";
        if (line[i] == '"')
        {
            i++;
            var sb = new StringBuilder();
            while (i < line.Length)
            {
                char c = line[i];
                if (c == '\\' && i + 1 < line.Length) { sb.Append(line[i + 1]); i += 2; continue; }
                if (c == '"') { i++; break; }
                sb.Append(c);
                i++;
            }
            return sb.ToString();
        }
        if (line[i] == '[')
        {
            int end = line.IndexOf(']', i);
            if (end < 0) return "";
            return line.Substring(i + 1, end - i - 1);
        }
        int stop = i;
        while (stop < line.Length && line[stop] != ',' && line[stop] != '}') stop++;
        return line.Substring(i, stop - i).Trim();
    }

    private static double Number(string line, string key, double fallback)
    {
        string raw = Field(line, key);
        double value;
        if (double.TryParse(raw, NumberStyles.Float, Inv, out value)) return value;
        return fallback;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct MONITORINFO
    {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public int dwFlags;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct MONITORINFOEX
    {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public int dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string szDevice;
    }

#if INPUT_FIXTURE
    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int X, Y; }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct INPUT
    {
        [FieldOffset(0)] public uint type;
        [FieldOffset(8)] public MOUSEINPUT mi;
    }

    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] private static extern uint SendInput(uint count, INPUT[] inputs, int size);

    [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out POINT point);
#endif

    private delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdc, ref RECT rect, IntPtr data);

    private const int GwlStyle = -16;
    private const long WsCaption = 0x00C00000L;
    private const uint MonitorDefaultToNearest = 2;
    private const int DwmwaExtendedFrameBounds = 9;
    private const int DwmwaCloaked = 14;

    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hwnd, StringBuilder name, int max);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool IsZoomed(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern IntPtr GetWindowLongPtr(IntPtr hwnd, int index);
    [DllImport("user32.dll")] private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] private static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFO info);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "GetMonitorInfoW")]
    private static extern bool GetMonitorInfoEx(IntPtr monitor, ref MONITORINFOEX info);
    [DllImport("user32.dll")] private static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc proc, IntPtr data);
    [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("shcore.dll")] private static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint dpiX, out uint dpiY);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out RECT value, int size);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)] private static extern int SHQueryUserNotificationState(out int state);
    [DllImport("kernel32.dll")] private static extern IntPtr OpenProcess(int access, bool inherit, int pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder name, ref int size);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
}
