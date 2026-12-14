using System;
using System.IO;
using System.IO.Pipes;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using System.Threading.Tasks;
using System.Collections.Generic;

public static partial class ProbePreflight {
    [DllImport(Kernel,SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref nuint size);
    [DllImport(Kernel,SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list,int flags,nuint key,IntPtr value,nuint size,IntPtr old,IntPtr result);
    [DllImport(Kernel)] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport(Kernel,SetLastError=true,CharSet=CharSet.Unicode,ExactSpelling=true)]
    static extern bool CreateProcessW(string file,StringBuilder command,IntPtr procAttr,IntPtr threadAttr,bool inherit,
      uint flags,IntPtr env,string cwd,ref Startup startup,out Child child);
    [DllImport(Kernel,SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport(Kernel,SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint exit);
    [DllImport(Kernel,SetLastError=true)] static extern bool TerminateProcess(IntPtr process,uint exit);
    [DllImport(Kernel,SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle,uint milliseconds);
    [DllImport(Kernel,SetLastError=true)] static extern bool GetNamedPipeClientProcessId(Microsoft.Win32.SafeHandles.SafePipeHandle pipe,out int pid);
    [DllImport(Kernel,SetLastError=true)] static extern bool GetProcessTimes(IntPtr process,out long started,out long exited,out long kernel,out long user);
    [DllImport(Kernel,SetLastError=true,CharSet=CharSet.Unicode,ExactSpelling=true)]
    static extern bool QueryFullProcessImageNameW(IntPtr process,uint flags,StringBuilder path,ref int size);

    [StructLayout(LayoutKind.Explicit,Size=112)]
    struct Startup {
        [FieldOffset(0)] public int Size;
        [FieldOffset(104)] public IntPtr Attributes;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Child { public IntPtr Process,Thread; public int Id,Tid; }

    // Only the local, fixed inert test entry may be created. Nothing inherited.
    static Child StartFixture(IntPtr job, string node, string root, string scenario, string pipe, string environment) {
        nuint size=0;
        bool initial=InitializeProcThreadAttributeList(IntPtr.Zero,1,0,ref size);
        Require(!initial && Marshal.GetLastWin32Error()==122 && size>0 && size<65536, "attribute-size");
        IntPtr list=Marshal.AllocHGlobal((int)size), jobList=IntPtr.Zero, env=IntPtr.Zero;
        bool initialized=false;
        try {
            Native(InitializeProcThreadAttributeList(list,1,0,ref size),"attribute-list");
            initialized=true;
            jobList=Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobList,job);
            Native(UpdateProcThreadAttribute(list,0,0x2000D,jobList,(nuint)IntPtr.Size,IntPtr.Zero,IntPtr.Zero),"job-list");
            env=Marshal.StringToHGlobalUni(environment);
            var startup=new Startup { Size=112,Attributes=list };
            var cmd=new StringBuilder("\"" + node + "\" tests/windows/job-root.mjs " + scenario + " " + pipe);
            // EXTENDED_STARTUPINFO_PRESENT, UNICODE_ENVIRONMENT, SUSPENDED, NO_WINDOW
            Native(CreateProcessW(node,cmd,IntPtr.Zero,IntPtr.Zero,false,0x08080404,env,root,ref startup,out Child child),"create");
            return child;
        } finally {
            if(initialized) DeleteProcThreadAttributeList(list);
            Marshal.FreeHGlobal(list);
            Marshal.FreeHGlobal(jobList);
            Marshal.FreeHGlobal(env);
        }
    }
    static void Member(IntPtr job,Process proc,bool expected,string node) {
        Native(IsProcessInJob(proc.Handle,job,out bool found),"membership");
        Require(found==expected && !proc.HasExited,"wrong-member");
        if(expected) {
            int size=32768;
            var path=new StringBuilder(size);
            Native(QueryFullProcessImageNameW(proc.Handle,0,path,ref size),"image-path");
            Require(String.Equals(path.ToString(),node,StringComparison.OrdinalIgnoreCase),"wrong-image");
        }
    }
    static (int total,int active,int[] ids) ReadJob(IntPtr job) {
        var buf=Marshal.AllocHGlobal(128);
        try {
            Native(QueryInformationJobObject(job,1,buf,48,out int length),"account");
            Require(length>=48,"account-size");
            int total=Marshal.ReadInt32(buf,36), active=Marshal.ReadInt32(buf,40);
            Native(QueryInformationJobObject(job,3,buf,128,out length),"member-list");
            int count=Marshal.ReadInt32(buf,4);
            Require(count>=0 && count<=4 && count==Marshal.ReadInt32(buf) && length>=8+count*8,
                $"member-count-{total}-{active}-{count}-{Marshal.ReadInt32(buf)}-{length}");
            var ids=new int[count];
            for(int i=0;i<count;i++) ids[i]=checked((int)Marshal.ReadInt64(buf,8+i*8));
            return (total,active,ids);
        } finally { Marshal.FreeHGlobal(buf); }
    }
    sealed class StopForm : Form {
        protected override bool ShowWithoutActivation => true;
        public StopForm(Action stop,bool manual) {
            Text="大肥鱼 · J0"; Width=250; Height=90;
            StartPosition=FormStartPosition.Manual;
            var work=Screen.PrimaryScreen.WorkingArea;
            Left=work.Right-Width-16;
            Top=work.Bottom-Height-16;
            var button=new Button { Dock=DockStyle.Fill,Text=manual?"等待就绪":"中止自动预试" };
            button.Name="stop";
            button.Click+=(s,e)=>stop();
            FormClosing+=(s,e)=>{ if(e.CloseReason==CloseReason.UserClosing) e.Cancel=true; };
            Controls.Add(button);
        }
    }
    public static string Exercise(string scenario,string node,string root,string environment,int judgeId,string shell) {
        bool peer=scenario=="wire" || scenario=="invalid" || scenario=="stderr" || scenario=="silence" || scenario=="slow" || scenario=="order" || scenario=="delay" || scenario=="stale" || scenario=="banner" || scenario=="warning";
        Require(peer || scenario=="held" || scenario=="normal" || scenario=="denied" || scenario=="timeout" ||
            scenario=="controller" || scenario=="button","bad-case");
        return InspectJob((job,outer)=>{
            Require(outer,"no-outer-job");
            using var judge=Process.GetProcessById(judgeId);
            Member(job,judge,false,node);
            string pipeId=Guid.NewGuid().ToString("N");
            using var pipe=new NamedPipeServerStream(pipeId,PipeDirection.InOut,1,PipeTransmissionMode.Byte,
                PipeOptions.Asynchronous|PipeOptions.CurrentUserOnly,128,128);
            using var shown=new ManualResetEventSlim(false);
            var clock=Stopwatch.StartNew();
            long stopped=-1;
            int reason=0;
            bool disposed=false;
            int deadline=scenario=="timeout"?3500:scenario=="button"?20000:10000;
            object sync=new object();
            void Stop(int kind) {
                lock(sync) {
                    if(disposed || reason!=0) return;
                    stopped=clock.ElapsedMilliseconds;
                    reason=TerminateJobObject(job,71) ? kind : -1;
                }
            }
            StopForm form=null;
            var ui=new Thread(()=>{
                try {
                    using var control=new StopForm(()=>Stop(2),scenario=="button");
                    form=control;
                    control.Shown+=(s,e)=>shown.Set();
                    Application.Run(control);
                } catch {Stop(3);}
            });
            ui.IsBackground=true;
            ui.SetApartmentState(ApartmentState.STA);
            ui.Start();
            var timer=new System.Threading.Timer(_=>Stop(4),null,deadline,Timeout.Infinite);
            void Guard() {
                Require(reason!=2,"stop-button");
                Require(reason!=3 && ui.IsAlive,"stop-ui-lost");
                Require(reason!=4 && clock.ElapsedMilliseconds<deadline,"stop-deadline");
                Require(reason==0,"stop-failure");
            }
            Child child=default;
            Process parent=null,leaf=null;
            var consoles=new List<Process>();
            string extra="";
            bool bound=false,finished=false;
            try {
                Require(shown.Wait(2500) && ui.IsAlive && reason==0,"stop-ui");
                var baseline=ReadJob(job);
                Require(baseline.total==0 && baseline.active==0 && baseline.ids.Length==0,"baseline");
                lock(sync) {
                    Guard();
                    child=StartFixture(job,node,root,scenario=="held"?"normal":scenario,pipeId,environment);
                }
                var first=ReadJob(job);
                Native(IsProcessInJob(child.Process,job,out bound),"root-membership");
                Require(bound && first.total==1 && first.active==1 && first.ids.Length==1 && first.ids[0]==child.Id,"root-proof");
                parent=Process.GetProcessById(child.Id);
                Member(job,parent,true,node);
                Native(GetProcessTimes(child.Process,out long birth,out _,out _,out _),"root-birth");
                Require(parent.StartTime.ToFileTimeUtc()==birth && WaitForSingleObject(child.Process,0)==258,"root-handle");
                bool resume=scenario!="denied";
                var connected=pipe.WaitForConnectionAsync();
                if(resume) {
                    lock(sync) {
                        Guard();
                        Require(ResumeThread(child.Thread)==1,"resume");
                    }
                    Native(CloseHandle(child.Thread),"thread-close"); child.Thread=IntPtr.Zero;
                    Require(connected.Wait(2000),"connect");
                    Native(GetNamedPipeClientProcessId(pipe.SafePipeHandle,out int client),"client");
                    Require(client==child.Id,"wrong-client");
                    var line=new byte[16];
                    int n=0;
                    while(n<line.Length) {
                        var read=pipe.ReadAsync(line,n,1);
                        while(!read.Wait(200)) {
                            lock(sync) Guard();
                            var interim=ReadJob(job);
                            Require(interim.total<=4 && interim.active<=interim.total,"interim");
                        }
                        Require(read.Result==1,"child-report");
                        if(line[n]==10) break;
                        n++;
                    }
                    Require(n>0 && n<line.Length && Int32.TryParse(Encoding.ASCII.GetString(line,0,n),out _),"child-id");
                    int pid=Int32.Parse(Encoding.ASCII.GetString(line,0,n));
                    leaf=Process.GetProcessById(pid);
                    Member(job,leaf,true,peer?shell:node);
                    Require(leaf.StartTime>=parent.StartTime && pid!=child.Id,"child-birth");
                    if(scenario=="held") {
                        var shortBuffer=Marshal.AllocHGlobal(16);
                        try {
                            bool ok=QueryInformationJobObject(job,3,shortBuffer,16,out _);
                            int error=Marshal.GetLastWin32Error();
                            Require(ok ? Marshal.ReadInt32(shortBuffer)>Marshal.ReadInt32(shortBuffer,4) :
                                error==234,"short-list");
                        } finally { Marshal.FreeHGlobal(shortBuffer); }
                    }
                    var live=ReadJob(job);
                    Require(live.total==live.ids.Length && live.active==live.total &&
                        new HashSet<int>(live.ids).Count==live.ids.Length &&
                        Array.IndexOf(live.ids,pid)>=0 && Array.IndexOf(live.ids,child.Id)>=0,"live");
                    // Each hidden console may have a distinct Windows console host.
                    // Account for it only with a held handle, exact system image,
                    // matching lifetime and membership in this specific fresh job.
                    foreach(int other in live.ids) {
                        if(other==pid || other==child.Id) continue;
                        var console=Process.GetProcessById(other);
                        consoles.Add(console);
                        Member(job,console,true,Path.Combine(Environment.SystemDirectory,"conhost.exe"));
                        Native(GetProcessTimes(console.Handle,out long start,out _,out _,out _),"console-time");
                        Require(start>=birth && start==console.StartTime.ToFileTimeUtc(),"console-birth");
                    }
                    if(scenario=="controller") {
                        // Private redirected stdout to the external witness. No
                        // process identifiers are logged or returned to the suite.
                        var members=new List<Process>{parent,leaf};
                        members.AddRange(consoles);
                        Console.WriteLine(String.Join(",",members.ConvertAll(p=>p.Id+"/"+p.StartTime.ToFileTimeUtc())));
                        Console.Out.Flush();
                        var ack=Task.Run(()=>Console.ReadLine());
                        Require(ack.Wait(1500) && ack.Result=="observed","witness");
                        lock(sync) {
                            Guard();
                            var final=ReadJob(job);
                            Require(final.active==members.Count && final.total==members.Count &&
                                final.ids.Length==members.Count && members.TrueForAll(p=>!p.HasExited &&
                                Array.IndexOf(final.ids,p.Id)>=0),"last-members");
                            // Intentional controller-only exit. Do not close the Job
                            // or run normal cleanup before the external witness checks.
                            Environment.Exit(79);
                        }
                        throw new InvalidOperationException("controller-survived");
                    } else if(scenario=="normal" || scenario=="held" || peer) {
                        Task release;
                        lock(sync) {
                            Guard();
                            if(!peer) stopped=clock.ElapsedMilliseconds;
                            release=pipe.WriteAsync(new byte[]{103,111},0,2);
                        }
                        Require(release.Wait(250),"release");
                        if(peer) {
                            while(!parent.WaitForExit(200)) {
                                var now=ReadJob(job);
                                lock(sync) Guard();
                                Require(now.total==live.total && now.active<=now.total,$"peer-change-{live.total}-{now.total}-{now.active}");
                            }
                            lock(sync) {
                                Guard();
                                stopped=clock.ElapsedMilliseconds;
                            }
                        }
                        Require(parent.WaitForExit(1000) && parent.ExitCode==0 && leaf.WaitForExit(0) && leaf.ExitCode==0,"normal");
                    } else {
                        if(scenario=="button") form.BeginInvoke(new Action(()=>form.Controls["stop"].Text="停止本轮隔离测试"));
                        while(!parent.WaitForExit(200)) {
                            Require(clock.ElapsedMilliseconds<deadline+1000,"termination-timeout");
                            var now=ReadJob(job);
                            Require(now.total==live.total && now.active<=now.total,"late-member");
                        }
                        lock(sync) Require(reason==(scenario=="button"?2:4),"timer");
                        Require(parent.ExitCode==71 && leaf.WaitForExit(1000) && leaf.ExitCode==71,"timer-exit");
                    }
                } else {
                    Require(!connected.IsCompleted && WaitForSingleObject(child.Process,50)==258,"ran-suspended");
                    Stop(1);
                    Require(reason==1 && parent.WaitForExit(1000) && parent.ExitCode==71 && !connected.IsCompleted,"denied");
                }
                parent.Dispose(); parent=null; leaf?.Dispose(); leaf=null;
                foreach (var console in consoles) {
                    Require(console.WaitForExit(500),"console-exit");
                    console.Dispose();
                }
                if(child.Thread!=IntPtr.Zero) { Native(CloseHandle(child.Thread),"thread-close"); child.Thread=IntPtr.Zero; }
                int expected=resume?2+consoles.Count:1;
                if(scenario=="held") {
                    Require(WaitForSingleObject(child.Process,0)==0,"handle-not-signalled");
                    Thread.Sleep(125);
                    var retained=ReadJob(job);
                    Require(retained.total==expected && retained.active<=expected,"held-delta");
                    extra=","+retained.active+","+retained.ids.Length;
                }
                Native(CloseHandle(child.Process),"root-close"); child.Process=IntPtr.Zero;
                if(scenario=="held") {
                    var after=ReadJob(job);
                    Require(after.total==expected && after.active<=expected,"release-delta");
                    extra+=","+after.active+","+after.ids.Length;
                }
                long zero=-1;
                while(clock.ElapsedMilliseconds-stopped<5000) {
                    Member(job,judge,false,node);
                    var row=ReadJob(job);
                    Require(row.total==expected && row.active<=expected,"delta");
                    if(row.active==0 && row.ids.Length==0) {
                        long now=clock.ElapsedMilliseconds;
                        if(zero>=0 && now-zero>=100) {
                            Require(now-stopped<=5000 && reason==(resume?(scenario=="timeout"?4:scenario=="button"?2:0):1),"stop-reason");
                            finished=true;
                            return String.Join(",",expected,now-zero,now-stopped,consoles.Count)+extra;
                        }
                        if(zero<0) zero=now;
                    } else zero=-1;
                    Thread.Sleep(110);
                }
                throw new InvalidOperationException("cleanup");
            } finally {
                timer.DisposeAsync().AsTask().GetAwaiter().GetResult();
                lock(sync) disposed=true;
                if(!finished) {
                    TerminateJobObject(job,72);
                    if(child.Process!=IntPtr.Zero) {
                        if(!bound) TerminateProcess(child.Process,72);
                        WaitForSingleObject(child.Process,1000);
                    }
                }
                leaf?.Dispose(); parent?.Dispose();
                foreach (var console in consoles) console.Dispose();
                if(child.Thread!=IntPtr.Zero) CloseHandle(child.Thread);
                if(child.Process!=IntPtr.Zero) CloseHandle(child.Process);
                if(form!=null && form.IsHandleCreated) form.BeginInvoke(new Action(()=>Application.ExitThread()));
                Require(ui.Join(1500),"stop-ui-exit");
            }
        });
    }
}
