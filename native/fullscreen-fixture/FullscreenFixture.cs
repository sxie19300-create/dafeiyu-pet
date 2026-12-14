// 全屏保护测试夹具：铺满活动屏的无边框置顶窗口，用来在真机上制造"前台全屏"场景。
//
// 只用于 Phase 0.1 的自动化验收，不进入产品构建。
// 用法：fullscreen-fixture.exe [毫秒]         —— 显示后最多存活指定毫秒（默认 12000）
//       fullscreen-fixture.exe --exit-on-stdin —— 读 stdin 一行后立即退出
// 协议：stdout 输出 READY <handle> <x> <y> <w> <h>，随后等待；退出码 0。

using System;
using System.Drawing;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

internal static class FullscreenFixture
{
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("shcore.dll")] private static extern int SetProcessDpiAwareness(int value);

    [STAThread]
    private static int Main(string[] args)
    {
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
        catch (Exception) { try { SetProcessDpiAwareness(2); } catch (Exception) { } }

        int lifetimeMs = 12000;
        bool exitOnStdin = false;
        foreach (string arg in args)
        {
            if (arg == "--exit-on-stdin") { exitOnStdin = true; continue; }
            int parsed;
            if (int.TryParse(arg, NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed) && parsed > 0)
            {
                lifetimeMs = Math.Min(parsed, 120000);
            }
        }

        Application.EnableVisualStyles();
        Rectangle bounds = Screen.PrimaryScreen.Bounds;
        var form = new Form();
        form.FormBorderStyle = FormBorderStyle.None;
        form.StartPosition = FormStartPosition.Manual;
        form.Bounds = bounds;
        form.TopMost = true;
        form.ShowInTaskbar = false;
        form.BackColor = Color.Black;
        form.Text = "fullscreen-fixture";
        form.Shown += delegate
        {
            SetForegroundWindow(form.Handle);
            Console.Out.Write("READY " + form.Handle.ToInt64().ToString("x", CultureInfo.InvariantCulture) + " "
                + bounds.X.ToString(CultureInfo.InvariantCulture) + " "
                + bounds.Y.ToString(CultureInfo.InvariantCulture) + " "
                + bounds.Width.ToString(CultureInfo.InvariantCulture) + " "
                + bounds.Height.ToString(CultureInfo.InvariantCulture) + "\n");
            Console.Out.Flush();
        };

        var closer = new Thread(delegate()
        {
            if (exitOnStdin)
            {
                Console.In.ReadLine();
                // Exit on EOF too, including parent termination.
            }
            else
            {
                Thread.Sleep(lifetimeMs);
            }
            try { form.BeginInvoke((Action)(() => form.Close())); } catch (Exception) { }
        });
        closer.IsBackground = true;
        closer.Start();

        Application.Run(form);
        return 0;
    }
}
