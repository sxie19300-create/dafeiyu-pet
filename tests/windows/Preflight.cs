using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Collections.Generic;
using System.Threading;

// Read-only desktop geometry and an empty-job capability check. No application
// process is created or assigned by these checks. Windows x64 ABI only.
public static partial class ProbePreflight {
    const string Kernel = "kernel32.dll";
    const string User = "user32.dll";
    [DllImport(Kernel,SetLastError=true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
    [DllImport(Kernel,SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
    [DllImport(Kernel,SetLastError=true)] static extern bool GetHandleInformation(IntPtr h, out uint flags);
    [DllImport(Kernel,SetLastError=true)] static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr port, IntPtr key, uint threads);
    [DllImport(Kernel,SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr data, int size);
    [DllImport(Kernel,SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr data, int size, out int length);
    [DllImport(Kernel,SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport(User,SetLastError=true)] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport(User)] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonitorCallback callback, IntPtr data);
    [DllImport(User)] static extern bool GetMonitorInfoW(IntPtr handle, ref MonitorInfo info);
    [DllImport(User)] static extern int GetDisplayConfigBufferSizes(uint flags, out uint paths, out uint modes);
    [DllImport(User)] static extern int QueryDisplayConfig(uint flags, ref uint paths, IntPtr p, ref uint modes, IntPtr m, IntPtr topology);
    delegate bool MonitorCallback(IntPtr monitor, IntPtr dc, IntPtr rect, IntPtr data);
    [StructLayout(LayoutKind.Sequential)]
    struct Rect { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)]
    struct MonitorInfo { public int size; public Rect screen, work; public uint flags; }

    static void Require(bool ok, string step) {
        if (!ok) throw new InvalidOperationException(step);
    }
    static void Native(bool ok, string step) {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), step);
    }
    static void Empty(IntPtr job, IntPtr buf) {
        // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION on x64: lifetime/active at 36/40.
        Native(QueryInformationJobObject(job, 1, buf, 48, out int read), "accounting");
        Require(read >= 48 && Marshal.ReadInt32(buf,36)==0 && Marshal.ReadInt32(buf,40)==0, "job not empty");
        Native(QueryInformationJobObject(job, 3, buf, 16, out read), "member list");
        Require(read >= 8 && Marshal.ReadInt32(buf)==0 && Marshal.ReadInt32(buf,4)==0, "unexpected member");
    }
    public static string Job() => InspectJob(null);
    static string InspectJob(Func<IntPtr,bool,string> fixture) {
        Require(IntPtr.Size==8, "unsupported ABI");
        using var current = Process.GetCurrentProcess();
        Native(IsProcessInJob(current.Handle, IntPtr.Zero, out bool outer), "outer job");
        IntPtr job=IntPtr.Zero, port=IntPtr.Zero;
        var buf=Marshal.AllocHGlobal(144);
        try {
            job=CreateJobObjectW(IntPtr.Zero,IntPtr.Zero);
            Native(job!=IntPtr.Zero, "create job");
            Native(GetHandleInformation(job,out uint flags), "job handle");
            Require((flags&1)==0, "inheritable job");
            Native(IsProcessInJob(current.Handle,job,out bool member), "controller membership");
            Require(!member, "controller inside job");
            // ExtendedLimitInformation carries BasicLimitInformation.LimitFlags at offset 16.
            Marshal.Copy(new byte[144],0,buf,144);
            Marshal.WriteInt32(buf,16,0x2000);
            Native(SetInformationJobObject(job,9,buf,144), "set limits");
            Marshal.WriteInt32(buf,16,0);
            Native(QueryInformationJobObject(job,9,buf,144,out int read), "read limits");
            Require(read>=144 && (Marshal.ReadInt32(buf,16)&0x3800)==0x2000, "invalid limits");
            port=CreateIoCompletionPort(new IntPtr(-1),IntPtr.Zero,IntPtr.Zero,1);
            Native(port!=IntPtr.Zero, "create port");
            Marshal.WriteIntPtr(buf,0,new IntPtr(1));
            Marshal.WriteIntPtr(buf,8,port);
            Native(SetInformationJobObject(job,7,buf,16), "bind port");
            var time=Stopwatch.StartNew();
            Empty(job,buf);
            var first=time.ElapsedMilliseconds;
            Thread.Sleep(110);
            Empty(job,buf);
            var gap=time.ElapsedMilliseconds-first;
            Require(gap>=100 && gap<=500, "query interval");
            if (fixture != null) return fixture(job,outer);
            return $"J0 preflight: outer={outer}, controllerOutside=true, limits=0x2000, port=true, emptyGapMs={gap}";
        } finally {
            Marshal.FreeHGlobal(buf);
            bool jobClosed=job==IntPtr.Zero || CloseHandle(job);
            bool portClosed=port==IntPtr.Zero || CloseHandle(port);
            Require(jobClosed && portClosed, "release");
        }
    }

    static uint ActivePaths() {
        int status=GetDisplayConfigBufferSizes(2,out uint paths,out uint modes);
        if(status!=0) throw new Win32Exception(status, "display sizes");
        Require(paths>0 && modes>0 && paths<=256 && modes<=1024,"display capacity");
        // Oversized storage. Only the returned path count is reported. No
        // per-display identity, scale or desktop coverage is inferred.
        IntPtr p=Marshal.AllocHGlobal(checked((int)paths*128));
        try {
            IntPtr m=Marshal.AllocHGlobal(checked((int)modes*128));
            try {
                status=QueryDisplayConfig(2,ref paths,p,ref modes,m,IntPtr.Zero);
                if(status!=0) throw new Win32Exception(status, "display paths");
                return paths;
            } finally {Marshal.FreeHGlobal(m);}
        } finally {Marshal.FreeHGlobal(p);}
    }
    public static string Displays() {
        var previous=SetThreadDpiAwarenessContext(new IntPtr(-4));
        Native(previous!=IntPtr.Zero, "PMv2");
        try {
            uint paths=ActivePaths();
            var screens=new List<string>();
            bool ok=EnumDisplayMonitors(IntPtr.Zero,IntPtr.Zero,(monitor,dc,rect,data)=>{
                var info=new MonitorInfo { size=Marshal.SizeOf<MonitorInfo>() };
                if(!GetMonitorInfoW(monitor,ref info)) return false;
                var r=info.screen;
                var w=info.work;
                if(r.right<=r.left || r.bottom<=r.top || w.right<=w.left || w.bottom<=w.top) return false;
                screens.Add($"screen=[{r.left},{r.top},{r.right},{r.bottom}] work=[{w.left},{w.top},{w.right},{w.bottom}] primary={(info.flags&1)!=0}");
                return true;
            },IntPtr.Zero);
            Require(ok && screens.Count>0 && paths==ActivePaths(),"display enumeration");
            return $"W1 preflight: paths={paths} monitors={screens.Count} " + String.Join(" / ",screens);
        } finally {
            Native(SetThreadDpiAwarenessContext(previous)!=IntPtr.Zero, "restore DPI");
        }
    }
}
