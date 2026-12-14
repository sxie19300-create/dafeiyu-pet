using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;

// Synthetic peer only. A separate stream is created for each invalid vector.
// The length prefixes in the invalid-vector harness never enter the v3 decoder.
public static class PipeVectors {
    const string Sid="0123456789abcdef0123456789abcdef";
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false,true);
    static void Check(bool ok) { if(!ok) throw new InvalidDataException(); }
    static byte[] Line(Stream input) {
        var data=new byte[512];
        for(int i=0;i<data.Length;i++) {
            int next=input.ReadByte();
            Check(next>=0 && next!=13);
            if(next==10) {
                Check(i>0);
                _=Utf8.GetString(data,0,i);
                return data[0..i];
            }
            data[i]=(byte)next;
            if(i==2) Check(data[0]!=239 || data[1]!=187 || data[2]!=191);
        }
        throw new InvalidDataException();
    }
    static void Message(byte[] data,string expected,int seq) {
        var reader=new Utf8JsonReader(data);
        Check(reader.Read() && reader.TokenType==JsonTokenType.StartObject);
        string[] keys=expected=="hello" ? new[]{"v","type","sid","seq","mainPid","hwnd"} : new[]{"v","type","sid","seq"};
        var seen=new HashSet<string>(StringComparer.Ordinal);
        foreach(var key in keys) {
            Check(reader.Read() && reader.TokenType==JsonTokenType.PropertyName && !reader.ValueIsEscaped &&
              reader.ValueTextEquals(key) && seen.Add(reader.GetString()));
            Check(reader.Read() && !reader.ValueIsEscaped);
            if(key=="v" || key=="seq" || key=="mainPid") {
                string token=Encoding.ASCII.GetString(reader.ValueSpan);
                Check(reader.TokenType==JsonTokenType.Number && token==(key=="v"?"3":key=="mainPid"?"101":seq.ToString()));
            } else {
                Check(reader.TokenType==JsonTokenType.String &&
                    reader.ValueTextEquals(key=="type"?expected:key=="sid"?Sid:"0000000000000010"));
            }
        }
        Check(reader.Read() && reader.TokenType==JsonTokenType.EndObject && !reader.Read());
    }
    static void Write(Stream output,string line) {
        output.Write(Utf8.GetBytes(line)); output.Flush();
    }
    public static void Run(string scenario) {
        using var input=Console.OpenStandardInput();
        using var output=Console.OpenStandardOutput();
        // A one-byte readiness signal belongs to the synthetic harness only.
        // It is consumed before either end begins the protocol under test.
        output.WriteByte(1);
        output.Flush();
        if(scenario=="wire") {
            Check(Utf8.GetString(Line(input))=="全屏测试");
            foreach(byte b in Utf8.GetBytes("全屏测试\n")) {output.WriteByte(b);output.Flush();}
            Message(Line(input),"hello",0);
            Write(output,"{\"v\":3,\"type\":\"ready\",\"sid\":\""+Sid+"\",\"seq\":0}\n");
            Message(Line(input),"poll",1);
            Write(output,"{\"v\":3,\"type\":\"sample\",\"sid\":\""+Sid+"\",\"seq\":1,\"layout\":1,\"changed\":true,\"complete\":false,\"cross\":false,\"unclassified\":false,\"screens\":\"1,0,0,2560,1600,0,2\",\"global\":\"unknown\",\"reason\":2}\n");
            Message(Line(input),"stop",2);
        } else if(scenario=="invalid") {
            using var reader=new BinaryReader(input,Utf8,true);
            int count=reader.ReadByte();
            Check(count>0 && count<=32);
            for(int i=0;i<count;i++) {
                int length=reader.ReadUInt16();
                Check(length>0 && length<=1024);
                var bytes=reader.ReadBytes(length);
                Check(bytes.Length==length);
                bool accepted=false;
                try {
                    using var stream=new MemoryStream(bytes);
                    Message(Line(stream),"poll",1);
                    Check(stream.Position==stream.Length);
                    accepted=true;
                } catch(Exception e) when(e is InvalidDataException || e is JsonException || e is DecoderFallbackException) {}
                output.WriteByte((byte)(accepted?1:0));
                output.Write(bytes);
            }
            output.Flush();
        } else if(scenario=="stderr") {
            Message(Line(input),"hello",0);
            using var error=Console.OpenStandardError();
            Write(error,"synthetic-fault\n");
        } else if(scenario=="order" || scenario=="slow" || scenario=="delay" ||
                  scenario=="stale" || scenario=="banner" || scenario=="warning") {
            Message(Line(input),"hello",0);
            string ready="{\"v\":3,\"type\":\"ready\",\"sid\":\""+Sid+"\",\"seq\":0}\n";
            if(scenario=="delay") System.Threading.Thread.Sleep(5300);
            Write(output,ready);
            if(scenario=="delay") return;
            Message(Line(input),"poll",1);
            if(scenario=="order" || scenario=="stale") {
                string id=scenario=="order"?Sid:"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
                int seq=scenario=="order"?2:1;
                Write(output,"{\"v\":3,\"type\":\"sample\",\"sid\":\""+id+"\",\"seq\":"+seq+
                    ",\"layout\":1,\"changed\":true,\"complete\":false,\"cross\":false,\"unclassified\":false,\"screens\":\"\",\"global\":\"unknown\",\"reason\":2}\n");
            } else if(scenario=="banner" || scenario=="warning") {
                Write(output,scenario+"\n");
            } else {
                for(int i=0;i<7;i++) {
                    Write(output,i==0?"{":" ");
                    System.Threading.Thread.Sleep(200);
                }
            }
        } else if(scenario=="silence") {
            Message(Line(input),"hello",0);
            Write(output,"{\"v\":3,\"type\":\"ready\",\"sid\":\""+Sid+"\",\"seq\":0}\n");
            var request=Task.Run(()=>input.ReadByte());
            Check(!request.Wait(3000));
        } else throw new InvalidDataException();
    }
}
