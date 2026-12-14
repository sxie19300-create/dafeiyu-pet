// 验收用 DPI 感知整屏截图（只写指定 PNG，不联网、不采集其他数据）。
// 仍然使用 .NET Framework 自带 csc 编译，不引入 NuGet 或原生依赖。

using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Windows.Forms;

static class ScreenCapture
{
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [STAThread]
    static int Main(string[] args)
    {
        if (args.Length != 1 || String.IsNullOrWhiteSpace(args[0]))
        {
            Console.Error.WriteLine("usage: screen-capture.exe <output.png>");
            return 2;
        }
        try
        {
            // 必须在任何 WinForms/Graphics 初始化之前切换为物理像素坐标。
            SetProcessDPIAware();
            Rectangle bounds = SystemInformation.VirtualScreen;
            using (Bitmap bitmap = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppArgb))
            using (Graphics graphics = Graphics.FromImage(bitmap))
            {
                graphics.CopyFromScreen(bounds.Left, bounds.Top, 0, 0, bounds.Size, CopyPixelOperation.SourceCopy);
                bitmap.Save(args[0], ImageFormat.Png);
            }
            Console.WriteLine("captured " + bounds.Width + "x" + bounds.Height);
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }
}
