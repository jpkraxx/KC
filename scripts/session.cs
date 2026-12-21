// Hjälpprogram för KogerConnect i Windows: listar och loggar ut sessioner på en server med Windows eget gränssnitt (WTS).
// Allt kommer på stdin, en base64-rad per fält, så att lösenordet aldrig syns på en kommandorad.
// Fält: list|logoff, server, användare, domän, lösenord, och för logoff även id, inloggningstid, användare, domän.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

[assembly: AssemblyTitle("KogerConnect sessioner")]
[assembly: AssemblyProduct("KogerConnect")]
[assembly: AssemblyCompany("Pilen Productions")]
[assembly: AssemblyCopyright("Pilen Productions")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

static class Program
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct SessionInfo { public int Id; public string Station; public int State; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct WtsInfo
    {
        public int State; public int Id;
        public int InBytes, OutBytes, InFrames, OutFrames, InPacked, OutPacked;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Station;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 17)] public string Domain;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 21)] public string User;
        public long Connect, Disconnect, LastInput, Logon, Current;
    }

    [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr WTSOpenServerW(string name);
    [DllImport("wtsapi32.dll")] static extern void WTSCloseServer(IntPtr server);
    [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool WTSEnumerateSessionsW(IntPtr server, int reserved, int version, out IntPtr list, out int count);
    [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool WTSQuerySessionInformationW(IntPtr server, int id, int what, out IntPtr data, out int bytes);
    [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSLogoffSession(IntPtr server, int id, bool wait);
    [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr p);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool LogonUserW(string user, string domain, string password, int type, int provider, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool ImpersonateLoggedOnUser(IntPtr token);

    const int UserName = 5, DomainName = 7, FullInfo = 24;

    class Session { public int Id, State; public string Station, User, Domain; public long Logon; }

    static string Text(IntPtr server, int id, int what)
    {
        IntPtr p; int n;
        if (!WTSQuerySessionInformationW(server, id, what, out p, out n)) throw new Win32Exception();
        try { return Marshal.PtrToStringUni(p) ?? ""; } finally { WTSFreeMemory(p); }
    }

    static Session Read(IntPtr server, int id)
    {
        IntPtr p; int n;
        if (!WTSQuerySessionInformationW(server, id, FullInfo, out p, out n)) throw new Win32Exception();
        WtsInfo i;
        try { i = (WtsInfo)Marshal.PtrToStructure(p, typeof(WtsInfo)); } finally { WTSFreeMemory(p); }
        // Namnen i WTSINFO är avkortade, så de fulla hämtas var för sig
        return new Session { Id = id, State = i.State, Station = i.Station, Logon = i.Logon, User = Text(server, id, UserName), Domain = Text(server, id, DomainName) };
    }

    static List<int> Ids(IntPtr server)
    {
        IntPtr p; int n;
        if (!WTSEnumerateSessionsW(server, 0, 1, out p, out n)) throw new Win32Exception();
        var ids = new List<int>();
        try
        {
            int size = Marshal.SizeOf(typeof(SessionInfo));
            for (int i = 0; i < n; i++) ids.Add(((SessionInfo)Marshal.PtrToStructure(IntPtr.Add(p, i * size), typeof(SessionInfo))).Id);
        }
        finally { WTSFreeMemory(p); }
        return ids;
    }

    /** null när sessionen inte finns. Felkoden för ett okänt nummer är samma som när servern inte svarar, så listan avgör. */
    static Session Find(IntPtr server, int id) { return Ids(server).Contains(id) ? Read(server, id) : null; }

    static List<Session> All(IntPtr server)
    {
        var all = new List<Session>();
        int denied = 0;
        foreach (int id in Ids(server))
        {
            // Andras sessioner kan vara dolda för kontot
            try { Session s = Read(server, id); if (s.User != "") all.Add(s); } catch (Win32Exception) { denied++; }
        }
        if (all.Count == 0 && denied > 0) throw new Win32Exception(5);
        return all;
    }

    static string Next()
    {
        string line = Console.In.ReadLine();
        if (line == null) throw new ArgumentException("fält saknas");
        return Encoding.UTF8.GetString(Convert.FromBase64String(line));
    }
    static string Pack(string s) { return Convert.ToBase64String(Encoding.UTF8.GetBytes(s)); }

    static bool Same(Session s, long logon, string user, string domain)
    {
        return s != null && s.Logon == logon && string.Equals(s.User, user, StringComparison.OrdinalIgnoreCase) && string.Equals(s.Domain, domain, StringComparison.OrdinalIgnoreCase);
    }

    static int Main()
    {
        try
        {
            string what = Next(), name = Next(), user = Next(), domain = Next(), password = Next();
            // Tomt namn betyder den här datorn för Windows, och det får aldrig hända här
            if (name.Trim() == "" || (what != "list" && what != "logoff")) throw new ArgumentException("fel fält");
            if (user != "")
            {
                IntPtr token;
                // 9 = NEW_CREDENTIALS: kontot gäller bara mot servern, som runas /netonly
                if (!LogonUserW(user, user.Contains("@") ? null : domain, password, 9, 3, out token)) throw new Win32Exception();
                if (!ImpersonateLoggedOnUser(token)) throw new Win32Exception();
            }
            IntPtr server = WTSOpenServerW(name);
            if (server == IntPtr.Zero) throw new Win32Exception(); // noll är den här datorn
            try
            {
                if (what == "list")
                {
                    foreach (Session s in All(server)) Console.WriteLine("s " + s.Id + " " + s.State + " " + s.Logon + " " + Pack(s.User) + " " + Pack(s.Domain) + " " + Pack(s.Station));
                    Console.WriteLine("ok");
                    return 0;
                }
                int id = int.Parse(Next()); long logon = long.Parse(Next()); string who = Next(), where = Next();
                // Numren återanvänds, så det måste fortfarande vara samma inloggning
                if (who == "" || !Same(Find(server, id), logon, who, where)) { Console.WriteLine("gone"); return 0; }
                if (!WTSLogoffSession(server, id, false)) throw new Win32Exception();
                for (int i = 0; i < 30; i++)
                {
                    Thread.Sleep(500);
                    try { if (!Same(Find(server, id), logon, who, where)) { Console.WriteLine("done"); return 0; } }
                    catch (Win32Exception) { /* går inte att läsa just nu, så fråga igen */ }
                }
                Console.WriteLine("waiting");
                return 0;
            }
            finally { WTSCloseServer(server); }
        }
        catch (Win32Exception e) { Console.WriteLine("error " + e.NativeErrorCode); return 1; }
        catch (Exception) { Console.WriteLine("error -1"); return 1; }
    }
}
