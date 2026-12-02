// Watches PC/SC card readers (e.g. HID OMNIKEY 5022) through Windows' own winscard.dll: no vendor SDK needed.
// Writes one line per event to stdout, tab separated:
//   READERS <json array of reader names>     the connected readers changed (empty array = no reader)
//   CARD    <reader> <UID hex> <ATR hex>     a tag/card was placed on a reader
//   NOUID   <reader> <error>                 a tag was placed but its ID could not be read
//   REMOVED <reader>                         the tag was taken off
//   ERROR   <message>
//   WRITTEN   <job> <UID> <tag type>         a WRITE job finished and was read back OK
//   WRITEFAIL <job> <message>                a WRITE job failed (nothing or part was written)
// Reads one command per line from stdin:
//   READ     <job> <UID> <bytes>           read ISO 15693 user memory from block 0 -> MEM <job> <hex> | READFAIL <job> <msg>
//   WRITERAW <job> <UID> <data hex> [mask]  write these bytes to ISO 15693 blocks from 0 (e.g. a 2APL image), read back;
//                                          mask '0110…' = only the blocks marked 1 (the ones that change)
//   WRITE  <job> <UID> <text hex>            write the text to the tag with this UID (it must be on the reader):
//                                            MIFARE Classic blocks 4-6, Ultralight/NTAG as an NDEF text record, ISO 15693 from block 0
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class Pcsc
{
    [DllImport("winscard.dll")] static extern int SCardEstablishContext(uint scope, IntPtr r1, IntPtr r2, out IntPtr ctx);
    [DllImport("winscard.dll")] static extern int SCardReleaseContext(IntPtr ctx);
    [DllImport("winscard.dll", CharSet = CharSet.Unicode)] static extern int SCardListReadersW(IntPtr ctx, string groups, char[] readers, ref int len);
    [DllImport("winscard.dll", CharSet = CharSet.Unicode)] static extern int SCardGetStatusChangeW(IntPtr ctx, int timeout, [In, Out] ReaderState[] states, int count);
    [DllImport("winscard.dll", CharSet = CharSet.Unicode)] static extern int SCardConnectW(IntPtr ctx, string reader, int share, int protocols, out IntPtr card, out int active);
    [DllImport("winscard.dll")] static extern int SCardDisconnect(IntPtr card, int disposition);
    [DllImport("winscard.dll")] static extern int SCardTransmit(IntPtr card, IntPtr sendPci, byte[] send, int sendLen, IntPtr recvPci, byte[] recv, ref int recvLen);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct ReaderState
    {
        public string Reader;
        public IntPtr UserData;
        public int CurrentState;
        public int EventState;
        public int AtrLength;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 36)] public byte[] Atr;
    }

    const int STATE_UNAWARE = 0, STATE_IGNORE = 0x1, STATE_CHANGED = 0x2, STATE_UNAVAILABLE = 0x8, STATE_EMPTY = 0x10, STATE_PRESENT = 0x20;
    const int E_TIMEOUT = unchecked((int)0x8010000A), E_NO_READERS = unchecked((int)0x8010002E), E_NO_SERVICE = unchecked((int)0x8010001D),
              E_SERVICE_STOPPED = unchecked((int)0x8010001E), E_INVALID_HANDLE = unchecked((int)0x80100003), E_CANCELLED = unchecked((int)0x80100002);
    const string PNP = "\\\\?PnP?\\Notification";

    class Job { public string Kind, Id, Uid; public byte[] Data; public int Len; public string Mask; }
    static readonly object jobLock = new object();
    static Job pending;
    static IntPtr waitCtx = IntPtr.Zero; // cancelled to wake the watcher when a job arrives

    [DllImport("winscard.dll")] static extern int SCardCancel(IntPtr ctx);

    static void ReadCommands()
    {
        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            var p = line.Split('\t');
            Job job = null;
            if (p.Length >= 4 && (p[0] == "WRITE" || p[0] == "WRITERAW"))
            {
                byte[] data;
                try { data = FromHex(p[3]); } catch { Emit("WRITEFAIL", p[1], "bad data"); continue; }
                job = new Job { Kind = p[0], Id = p[1], Uid = p[2].ToUpperInvariant(), Data = data, Mask = p.Length >= 5 ? p[4] : null };
            }
            else if (p.Length >= 4 && p[0] == "READ")
            {
                int len; if (!int.TryParse(p[3], out len) || len < 4 || len > 128) len = 64;
                job = new Job { Kind = "READ", Id = p[1], Uid = p[2].ToUpperInvariant(), Len = len };
            }
            if (job != null)
            {
                lock (jobLock) pending = job;
                var c = waitCtx; if (c != IntPtr.Zero) SCardCancel(c);
            }
        }
        Environment.Exit(0); // the agent closed: stop too
    }
    static byte[] FromHex(string h)
    {
        if (h.Length % 2 != 0) throw new FormatException();
        var b = new byte[h.Length / 2];
        for (int i = 0; i < b.Length; i++) b[i] = Convert.ToByte(h.Substring(i * 2, 2), 16);
        return b;
    }

    static void Emit(params string[] parts) { Console.Out.WriteLine(string.Join("\t", parts)); Console.Out.Flush(); }
    static string Hex(byte[] b, int n) { var sb = new StringBuilder(); for (int i = 0; i < n; i++) sb.Append(b[i].ToString("X2")); return sb.ToString(); }
    static string Code(int rc) { return "0x" + rc.ToString("X8"); }
    static string Json(List<string> names)
    {
        var sb = new StringBuilder("[");
        for (int i = 0; i < names.Count; i++) { if (i > 0) sb.Append(','); sb.Append('"').Append(names[i].Replace("\\", "\\\\").Replace("\"", "\\\"")).Append('"'); }
        return sb.Append(']').ToString();
    }

    static List<string> ListReaders(IntPtr ctx, out int rc)
    {
        var list = new List<string>();
        int len = 0;
        rc = SCardListReadersW(ctx, null, null, ref len);
        if (rc != 0) return list;
        var buf = new char[len];
        rc = SCardListReadersW(ctx, null, buf, ref len);
        if (rc != 0) return list;
        foreach (var s in new string(buf, 0, len).Split('\0')) if (s.Length > 0) list.Add(s);
        return list;
    }

    /** Reads the tag's UID with the standard PC/SC "Get Data" command FF CA 00 00 00. */
    static string ReadUid(IntPtr ctx, string reader, out string error)
    {
        error = null;
        IntPtr card; int proto;
        int rc = SCardConnectW(ctx, reader, 2 /* shared */, 3 /* T0 | T1 */, out card, out proto);
        if (rc != 0) rc = SCardConnectW(ctx, reader, 2, 0x10000 /* raw */, out card, out proto);
        if (rc != 0) { error = "connect " + Code(rc); return null; }
        IntPtr pci = Marshal.AllocHGlobal(8);
        try
        {
            Marshal.WriteInt32(pci, 0, proto);
            Marshal.WriteInt32(pci, 4, 8);
            var cmd = new byte[] { 0xFF, 0xCA, 0x00, 0x00, 0x00 };
            var resp = new byte[258];
            int n = resp.Length;
            rc = SCardTransmit(card, pci, cmd, cmd.Length, IntPtr.Zero, resp, ref n);
            if (rc != 0) { error = "transmit " + Code(rc); return null; }
            if (n < 2 || resp[n - 2] != 0x90 || resp[n - 1] != 0x00) { error = "status " + (n >= 2 ? Hex(new[] { resp[n - 2], resp[n - 1] }, 2) : "none"); return null; }
            if (n == 2) { error = "empty UID"; return null; }
            return Hex(resp, n - 2);
        }
        finally { Marshal.FreeHGlobal(pci); SCardDisconnect(card, 0 /* leave */); }
    }

    public static void Run()
    {
        var t = new Thread(ReadCommands) { IsBackground = true };
        t.Start();
        string lastReaders = null;
        while (true)
        {
            IntPtr ctx;
            int rc = SCardEstablishContext(0 /* user */, IntPtr.Zero, IntPtr.Zero, out ctx);
            if (rc != 0)
            {
                // Windows stops the smart card service when no reader is plugged in
                if (lastReaders != "[]") { Emit("READERS", "[]"); lastReaders = "[]"; }
                Thread.Sleep(2000);
                continue;
            }
            try { Watch(ctx, ref lastReaders); }
            catch (Exception e) { Emit("ERROR", e.Message.Replace('\t', ' ').Replace('\n', ' ')); Thread.Sleep(1000); }
            finally { SCardReleaseContext(ctx); }
        }
    }

    /** Watches until the reader list changes or the service stops; the caller then starts again. */
    static void Watch(IntPtr ctx, ref string lastReaders)
    {
        int rc;
        var names = ListReaders(ctx, out rc);
        if (rc != 0 && rc != E_NO_READERS) { if (rc == E_NO_SERVICE || rc == E_SERVICE_STOPPED) { names.Clear(); } else { Emit("ERROR", "list readers " + Code(rc)); } }
        string json = Json(names);
        if (json != lastReaders) { Emit("READERS", json); lastReaders = json; }
        if (rc == E_NO_SERVICE || rc == E_SERVICE_STOPPED) { Thread.Sleep(2000); return; }

        var states = new ReaderState[names.Count + 1];
        for (int i = 0; i < names.Count; i++) states[i] = new ReaderState { Reader = names[i], CurrentState = STATE_UNAWARE, Atr = new byte[36] };
        states[names.Count] = new ReaderState { Reader = PNP, CurrentState = STATE_UNAWARE, Atr = new byte[36] };
        var present = new bool[names.Count];
        bool first = true;
        waitCtx = ctx;

        while (true)
        {
            RunJob(ctx, names, present);
            rc = SCardGetStatusChangeW(ctx, first ? 0 : 2000, states, states.Length);
            if (rc == E_TIMEOUT || rc == E_CANCELLED) { first = false; continue; }
            if (rc != 0)
            {
                if (rc != E_SERVICE_STOPPED && rc != E_NO_SERVICE && rc != E_INVALID_HANDLE && rc != E_NO_READERS) Emit("ERROR", "status " + Code(rc));
                Thread.Sleep(500);
                return;
            }
            for (int i = 0; i < names.Count; i++)
            {
                var s = states[i];
                if ((s.EventState & (STATE_UNAVAILABLE | STATE_IGNORE)) != 0 && (s.EventState & STATE_CHANGED) != 0) return; // reader unplugged
                bool has = (s.EventState & STATE_PRESENT) != 0;
                if (has && !present[i])
                {
                    string err;
                    string uid = ReadUid(ctx, names[i], out err);
                    string atr = Hex(s.Atr ?? new byte[0], Math.Min(s.AtrLength, 36));
                    if (uid != null) Emit("CARD", names[i], uid, atr, TypeOf(s.Atr, s.AtrLength)); else Emit("NOUID", names[i], err);
                }
                else if (!has && present[i]) Emit("REMOVED", names[i]);
                present[i] = has;
                states[i].CurrentState = s.EventState & ~STATE_CHANGED;
            }
            var p = states[names.Count];
            if (!first && (p.EventState & STATE_CHANGED) != 0) return; // a reader was plugged in or out
            states[names.Count].CurrentState = p.EventState & ~STATE_CHANGED;
            first = false;
        }
    }

    // ---------------------------------------------------------------- writing
    /** The tag type from the contactless ATR the reader makes up (PC/SC part 3: standard byte, then card name). */
    static string TypeOf(byte[] atr, int n)
    {
        if (atr == null || n < 15 || atr[4] != 0x80 || atr[5] != 0x4F) return "unknown";
        int ss = atr[12], name = (atr[13] << 8) | atr[14];
        if (ss >= 0x09 && ss <= 0x0C) return "iso15693";
        if (ss == 0x03)
        {
            if (name == 0x0001 || name == 0x0026) return "classic1k";
            if (name == 0x0002) return "classic4k";
            if (name == 0x0003 || name == 0x003A || name == 0x003B || name == 0x003C || name == 0x003D) return "ultralight";
        }
        return "unknown";
    }

    static void RunJob(IntPtr ctx, List<string> names, bool[] present)
    {
        Job job;
        lock (jobLock) { job = pending; pending = null; }
        if (job == null) return;
        int at = -1;
        for (int i = 0; i < names.Count; i++) if (present[i]) { at = i; break; }
        string fail = job.Kind == "READ" ? "READFAIL" : "WRITEFAIL";
        if (at < 0) { Emit(fail, job.Id, "No tag on the reader."); return; }
        string err;
        string type;
        if (job.Kind == "READ")
        {
            string hex = Raw15693(ctx, names[at], job, false, out err);
            if (hex != null) Emit("MEM", job.Id, hex); else Emit("READFAIL", job.Id, err);
        }
        else if (job.Kind == "WRITERAW")
        {
            if (Raw15693(ctx, names[at], job, true, out err) != null) Emit("WRITTEN", job.Id, job.Uid, "iso15693");
            else Emit("WRITEFAIL", job.Id, err);
        }
        else if (Write(ctx, names[at], job, out type, out err)) Emit("WRITTEN", job.Id, job.Uid, type);
        else Emit("WRITEFAIL", job.Id, err);
    }

    static int Apdu(IntPtr card, IntPtr pci, byte[] cmd, out byte[] data)
    {
        var resp = new byte[258]; int n = resp.Length; data = null;
        int rc = SCardTransmit(card, pci, cmd, cmd.Length, IntPtr.Zero, resp, ref n);
        if (rc != 0) return rc;
        if (n < 2) return -1;
        int sw = (resp[n - 2] << 8) | resp[n - 1];
        data = new byte[n - 2]; Array.Copy(resp, data, n - 2);
        return sw == 0x9000 ? 0 : sw;
    }
    static byte[] Cat(byte[] head, byte[] body) { var r = new byte[head.Length + body.Length]; head.CopyTo(r, 0); body.CopyTo(r, head.Length); return r; }
    static byte[] Slice(byte[] b, int at, int len) { var r = new byte[len]; for (int i = 0; i < len; i++) r[i] = at + i < b.Length ? b[at + i] : (byte)0; return r; }
    static bool Same(byte[] a, byte[] b, int len) { if (a == null || a.Length < len) return false; for (int i = 0; i < len; i++) if (a[i] != b[i]) return false; return true; }
    static string Sw(int rc) { return rc > 0 && rc <= 0xFFFF ? "status " + rc.ToString("X4") : Code(rc); }

    static bool Write(IntPtr ctx, string reader, Job job, out string type, out string error)
    {
        type = "unknown"; error = null;
        IntPtr card; int proto;
        int rc = SCardConnectW(ctx, reader, 2, 3, out card, out proto);
        if (rc != 0) { error = "Could not open the tag (" + Code(rc) + "). Hold it still on the reader."; return false; }
        IntPtr pci = Marshal.AllocHGlobal(8);
        try
        {
            Marshal.WriteInt32(pci, 0, proto); Marshal.WriteInt32(pci, 4, 8);
            byte[] d;
            // Still the same tag?
            rc = Apdu(card, pci, new byte[] { 0xFF, 0xCA, 0, 0, 0 }, out d);
            string uid = rc == 0 ? Hex(d, d.Length) : null;
            if (uid != job.Uid) { error = "A different tag is on the reader now (" + (uid ?? "unreadable") + ")."; return false; }
            // Tag type from the ATR
            int len = 64; var atr = new byte[64]; int st, pr;
            var rn = new char[256]; int rnl = rn.Length;
            if (SCardStatusW(card, rn, ref rnl, out st, out pr, atr, ref len) == 0) type = TypeOf(atr, len);
            // ISO 15693 library tags (NXP ICODE…) have an 8-byte UID with E0 as the top byte (readers give it either way round)
            if (type == "unknown" && uid.Length == 16 && (uid.StartsWith("E0") || uid.EndsWith("E0"))) type = "iso15693";
            if (type == "classic1k" || type == "classic4k") return WriteClassic(card, pci, job.Data, out error);
            if (type == "ultralight") return WritePages(card, pci, Ndef(job.Data), 4, 4, 36, out error);
            if (type == "iso15693") return WritePages(card, pci, job.Data, 0, 4, 28, out error);
            // Unknown: try the simplest layout (4-byte pages from page 4), checked by reading back
            if (WritePages(card, pci, job.Data, 4, 4, 36, out error)) { type = "pages"; return true; }
            error = "This tag type cannot be written by this reader (" + error + ").";
            return false;
        }
        finally { Marshal.FreeHGlobal(pci); SCardDisconnect(card, 0); }
    }

    /** NDEF message with one Text record ("en"), in a TLV, so phones and NFC apps can read it too (Ultralight / NTAG). */
    static byte[] Ndef(byte[] text)
    {
        var payload = Cat(new byte[] { 0x02, (byte)'e', (byte)'n' }, text);
        var rec = Cat(new byte[] { 0xD1, 0x01, (byte)payload.Length, 0x54 }, payload);
        return Cat(Cat(new byte[] { 0x03, (byte)rec.Length }, rec), new byte[] { 0xFE });
    }

    /**
     * ISO 15693 user memory, 4-byte blocks from block 0 (same APDUs as the 2CQR card reader SDK: FF B0 / FF D6).
     * write = false: reads job.Len bytes and returns them as hex. write = true: writes job.Data, reads it back to check.
     */
    static string Raw15693(IntPtr ctx, string reader, Job job, bool write, out string error)
    {
        error = null;
        IntPtr card; int proto;
        int rc = SCardConnectW(ctx, reader, 2, 3, out card, out proto);
        if (rc != 0) { error = "Could not open the tag (" + Code(rc) + "). Hold it still on the reader."; return null; }
        IntPtr pci = Marshal.AllocHGlobal(8);
        try
        {
            Marshal.WriteInt32(pci, 0, proto); Marshal.WriteInt32(pci, 4, 8);
            byte[] d;
            rc = Apdu(card, pci, new byte[] { 0xFF, 0xCA, 0, 0, 0 }, out d);
            string uid = rc == 0 ? Hex(d, d.Length) : null;
            if (uid != job.Uid) { error = "A different tag is on the reader now (" + (uid ?? "unreadable") + ")."; return null; }
            if (write)
            {
                int blocks = (job.Data.Length + 3) / 4;
                Func<int, bool> wanted = (i) => job.Mask == null || i >= job.Mask.Length || job.Mask[i] == '1';
                int count = 0;
                for (int i = 0; i < blocks; i++)
                {
                    if (!wanted(i)) continue;
                    rc = Apdu(card, pci, Cat(new byte[] { 0xFF, 0xD6, 0x00, (byte)i, 0x04 }, Slice(job.Data, i * 4, 4)), out d);
                    if (rc != 0) { error = "ISO 15693 write block " + i + " failed, " + Sw(rc) + ". The tag may be locked."; return null; }
                    count++;
                }
                if (count == 0) return "";
                // Read back the written blocks (one bulk read when the reader allows it) and compare
                byte[] back = ReadMem(card, pci, blocks * 4, out error);
                if (back == null) { error = "Written, but the check read failed: " + error; return null; }
                for (int i = 0; i < blocks; i++)
                    if (wanted(i) && !Same(Slice(back, i * 4, 4), Slice(job.Data, i * 4, 4), 4)) { error = "Read back of block " + i + " did not match what was written."; return null; }
                return "";
            }
            byte[] mem = ReadMem(card, pci, job.Len, out error);
            return mem == null ? null : Hex(mem, mem.Length);
        }
        finally { Marshal.FreeHGlobal(pci); SCardDisconnect(card, 0); }
    }

    /** ISO 15693 memory from block 0: one bulk read (FF B0 00 00 len) first, block by block when the reader refuses it. */
    static byte[] ReadMem(IntPtr card, IntPtr pci, int len, out string error)
    {
        error = null;
        byte[] d;
        int rc = Apdu(card, pci, new byte[] { 0xFF, 0xB0, 0x00, 0x00, (byte)len }, out d);
        if (rc == 0 && d != null && d.Length >= len) return Slice(d, 0, len);
        var outp = new byte[len];
        int n = (len + 3) / 4, got = 0;
        for (int i = 0; i < n; i++)
        {
            rc = Apdu(card, pci, new byte[] { 0xFF, 0xB0, 0x00, (byte)i, 0x04 }, out d);
            if (rc != 0) { if (i == 0) { error = "ISO 15693 read block 0 failed, " + Sw(rc); return null; } break; }
            Array.Copy(Slice(d, 0, 4), 0, outp, i * 4, Math.Min(4, len - i * 4));
            got++;
        }
        return got == n ? outp : Slice(outp, 0, got * 4);
    }

    [DllImport("winscard.dll", CharSet = CharSet.Unicode)] static extern int SCardStatusW(IntPtr card, char[] names, ref int namesLen, out int state, out int protocol, byte[] atr, ref int atrLen);

    /** 4-byte pages/blocks (MIFARE Ultralight / NTAG, ISO 15693) from `first`, at most `max` pages; read back to check. */
    static bool WritePages(IntPtr card, IntPtr pci, byte[] data, int first, int size, int max, out string error)
    {
        error = null;
        int pages = (data.Length + size - 1) / size;
        if (pages > max) { error = "The text is too long for this tag."; return false; }
        for (int i = 0; i < pages; i++)
        {
            byte[] d;
            int rc = Apdu(card, pci, Cat(new byte[] { 0xFF, 0xD6, 0x00, (byte)(first + i), (byte)size }, Slice(data, i * size, size)), out d);
            if (rc != 0) { error = "write page " + (first + i) + " failed, " + Sw(rc); return false; }
        }
        for (int i = 0; i < pages; i++)
        {
            byte[] d;
            int rc = Apdu(card, pci, new byte[] { 0xFF, 0xB0, 0x00, (byte)(first + i), (byte)size }, out d);
            if (rc != 0 || !Same(d, Slice(data, i * size, size), size)) { error = "read back of page " + (first + i) + " did not match"; return false; }
        }
        return true;
    }

    /** MIFARE Classic: blocks 4, 5, 6 (sector 1) with the factory key FFFFFFFFFFFF; read back to check. */
    static bool WriteClassic(IntPtr card, IntPtr pci, byte[] data, out string error)
    {
        error = null;
        if (data.Length > 48) { error = "The text is too long for this tag."; return false; }
        byte[] d;
        var key = new byte[] { 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF };
        // Load the key into the reader (volatile slot; OMNIKEY readers may want the non-volatile form)
        int rc = Apdu(card, pci, Cat(new byte[] { 0xFF, 0x82, 0x00, 0x00, 0x06 }, key), out d);
        if (rc != 0) rc = Apdu(card, pci, Cat(new byte[] { 0xFF, 0x82, 0x20, 0x00, 0x06 }, key), out d);
        if (rc != 0) { error = "the reader did not take the tag key, " + Sw(rc); return false; }
        rc = Apdu(card, pci, new byte[] { 0xFF, 0x86, 0x00, 0x00, 0x05, 0x01, 0x00, 0x04, 0x60, 0x00 }, out d);
        if (rc != 0) rc = Apdu(card, pci, new byte[] { 0xFF, 0x88, 0x00, 0x04, 0x60, 0x00 }, out d);
        if (rc != 0) { error = "The tag is locked with a key that is not the factory key (" + Sw(rc) + ")."; return false; }
        var full = Slice(data, 0, 48);
        for (int b = 0; b < 3; b++)
        {
            rc = Apdu(card, pci, Cat(new byte[] { 0xFF, 0xD6, 0x00, (byte)(4 + b), 0x10 }, Slice(full, b * 16, 16)), out d);
            if (rc != 0) { error = "write block " + (4 + b) + " failed, " + Sw(rc); return false; }
        }
        for (int b = 0; b < 3; b++)
        {
            rc = Apdu(card, pci, new byte[] { 0xFF, 0xB0, 0x00, (byte)(4 + b), 0x10 }, out d);
            if (rc != 0 || !Same(d, Slice(full, b * 16, 16), 16)) { error = "read back of block " + (4 + b) + " did not match"; return false; }
        }
        return true;
    }
}
