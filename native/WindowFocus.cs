using System;

using System.Collections.Generic;

using System.Diagnostics;

using System.Globalization;

using System.IO;

using System.Runtime.InteropServices;

using System.Text;

using System.Threading;



internal static class WindowFocus

{

    private const uint GaRootOwner = 3;

    private const int SwRestore = 9;

    private const int FormatMessageFromSystem = 0x00001000;

    private const int FormatMessageIgnoreInserts = 0x00000200;



    private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);



    [DllImport("user32.dll")]

    private static extern bool EnumWindows(

        EnumWindowsProc callback,

        IntPtr lParam);



    [DllImport("user32.dll")]

    private static extern bool IsWindowVisible(IntPtr hwnd);



    [DllImport("user32.dll")]

    private static extern int GetWindowTextLength(IntPtr hwnd);



    [DllImport("user32.dll")]

    private static extern IntPtr GetForegroundWindow();



    [DllImport("user32.dll")]

    private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);



    [DllImport("user32.dll")]

    private static extern bool IsWindow(IntPtr hwnd);



    [DllImport("user32.dll")]

    private static extern bool IsIconic(IntPtr hwnd);



    [DllImport("user32.dll", SetLastError = true)]

    private static extern bool ShowWindowAsync(IntPtr hwnd, int command);



    [DllImport("user32.dll", SetLastError = true)]

    private static extern bool BringWindowToTop(IntPtr hwnd);



    [DllImport("user32.dll", SetLastError = true)]

    private static extern IntPtr SetActiveWindow(IntPtr hwnd);



    [DllImport("user32.dll", SetLastError = true)]

    private static extern bool SetForegroundWindow(IntPtr hwnd);



    [DllImport("user32.dll", SetLastError = true)]

    private static extern uint GetWindowThreadProcessId(

        IntPtr hwnd,

        out uint processId);



    [DllImport("user32.dll", CharSet = CharSet.Unicode)]

    private static extern int GetWindowText(

        IntPtr hwnd,

        StringBuilder text,

        int maximum);



    [DllImport("user32.dll", SetLastError = true)]

    private static extern bool AttachThreadInput(

        uint attach,

        uint attachTo,

        bool attachInput);



    [DllImport("kernel32.dll")]

    private static extern uint GetCurrentThreadId();



    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]

    private static extern int FormatMessage(

        int flags,

        IntPtr source,

        int messageId,

        int languageId,

        StringBuilder buffer,

        int size,

        IntPtr arguments);



    public static int Main(string[] arguments)

    {

        try

        {

            if (arguments.Length == 1 && arguments[0] == "capture")

            {

                Capture();

                return 0;

            }

            if (arguments.Length == 2 && arguments[0] == "focus")

            {

                FocusArgument(arguments[1]);

                return 0;

            }

            if (arguments.Length == 2 && arguments[0] == "find")

            {

                FindArgument(arguments[1]);

                return 0;

            }

            if (arguments.Length == 1 && arguments[0] == "list")

            {

                ListCursorWindows();

                return 0;

            }



            WriteFailure(

                "Expected 'capture', 'list', 'focus <handle>', or 'find <base64 title>'.");

            return 0;

        }

        catch (Exception error)

        {

            WriteFailure(error.Message);

            return 0;

        }

    }



    private static void Capture()

    {

        IntPtr hwnd = GetForegroundWindow();

        if (hwnd == IntPtr.Zero)

        {

            WriteFailure("GetForegroundWindow returned no window.");

            return;

        }



        IntPtr root = GetAncestor(hwnd, GaRootOwner);

        if (root != IntPtr.Zero)

        {

            hwnd = root;

        }



        uint processId;

        GetWindowThreadProcessId(hwnd, out processId);

        string executable;

        using (Process owner = Process.GetProcessById((int)processId))

        {

            executable = Path.GetFileName(owner.MainModule.FileName);

        }

        if (!String.Equals(

            executable,

            "Cursor.exe",

            StringComparison.OrdinalIgnoreCase))

        {

            WriteFailure("The foreground window is not owned by Cursor.");

            return;

        }



        StringBuilder title = new StringBuilder(2048);

        GetWindowText(hwnd, title, title.Capacity);

        Console.WriteLine(

            "{\"ok\":true,\"handle\":" +

            JsonString(hwnd.ToInt64().ToString(CultureInfo.InvariantCulture)) +

            ",\"processId\":" +

            processId.ToString(CultureInfo.InvariantCulture) +

            ",\"title\":" +

            JsonString(title.ToString()) +

            "}");

    }



    private static void ListCursorWindows()

    {

        List<string> entries = new List<string>();

        bool enumWindowsSucceeded = true;

        int enumWindowsError = 0;

        try

        {

            EnumWindowsProc callback = delegate(IntPtr hwnd, IntPtr lParam)

            {

                if (!IsWindowVisible(hwnd))

                {

                    return true;

                }

                int length = GetWindowTextLength(hwnd);

                if (length == 0)

                {

                    return true;

                }

                StringBuilder text = new StringBuilder(length + 1);

                if (GetWindowText(hwnd, text, text.Capacity) == 0)

                {

                    return true;

                }

                string title = text.ToString();

                if (!title.EndsWith(" - Cursor", StringComparison.Ordinal))

                {

                    return true;

                }

                uint processId;

                GetWindowThreadProcessId(hwnd, out processId);

                string executable;

                try

                {

                    using (Process owner = Process.GetProcessById((int)processId))

                    {

                        executable = Path.GetFileName(owner.MainModule.FileName);

                    }

                }

                catch (Exception)

                {

                    return true;

                }

                if (!String.Equals(

                    executable,

                    "Cursor.exe",

                    StringComparison.OrdinalIgnoreCase))

                {

                    return true;

                }

                entries.Add(

                    "{\"handle\":" +

                    JsonString(hwnd.ToInt64().ToString(CultureInfo.InvariantCulture)) +

                    ",\"title\":" +

                    JsonString(title) +

                    "}");

                return true;

            };

            if (!EnumWindows(callback, IntPtr.Zero))

            {

                enumWindowsSucceeded = false;

                enumWindowsError = Marshal.GetLastWin32Error();

            }

            GC.KeepAlive(callback);

        }

        catch (Exception error)

        {

            WriteFailure("EnumWindows failed: " + error.Message);

            return;

        }

        if (!enumWindowsSucceeded)

        {

            WriteFailure(

                "EnumWindows returned false.",

                enumWindowsError);

            return;

        }

        Console.WriteLine(

            "{\"ok\":true,\"windows\":[" +

            String.Join(",", entries.ToArray()) +

            "]}");

    }



    private static void FindArgument(string encodedTitle)

    {

        string title;

        try

        {

            title = Encoding.UTF8.GetString(

                Convert.FromBase64String(encodedTitle));

        }

        catch (FormatException)

        {

            WriteFailure("The requested window title was not valid base64.");

            return;

        }

        if (title.Length == 0)

        {

            WriteFailure("The requested window title was empty.");

            return;

        }



        List<long> matches = new List<long>();

        bool enumWindowsSucceeded = true;

        int enumWindowsError = 0;

        try

        {

            EnumWindowsProc callback = delegate(IntPtr hwnd, IntPtr lParam)

            {

                if (!IsWindowVisible(hwnd))

                {

                    return true;

                }

                int length = GetWindowTextLength(hwnd);

                if (length == 0)

                {

                    return true;

                }

                StringBuilder text = new StringBuilder(length + 1);

                if (GetWindowText(hwnd, text, text.Capacity) == 0)

                {

                    return true;

                }

                if (!String.Equals(text.ToString(), title, StringComparison.Ordinal))

                {

                    return true;

                }



                uint processId;

                GetWindowThreadProcessId(hwnd, out processId);

                string executable;

                try

                {

                    using (Process owner = Process.GetProcessById((int)processId))

                    {

                        executable = Path.GetFileName(owner.MainModule.FileName);

                    }

                }

                catch (Exception)

                {

                    return true;

                }

                if (String.Equals(

                    executable,

                    "Cursor.exe",

                    StringComparison.OrdinalIgnoreCase))

                {

                    matches.Add(hwnd.ToInt64());

                }

                return true;

            };

            if (!EnumWindows(callback, IntPtr.Zero))

            {

                enumWindowsSucceeded = false;

                enumWindowsError = Marshal.GetLastWin32Error();

            }

            GC.KeepAlive(callback);

        }

        catch (Exception error)

        {

            WriteFailure("EnumWindows failed: " + error.Message);

            return;

        }



        if (!enumWindowsSucceeded)

        {

            WriteFailure(

                "EnumWindows returned false.",

                enumWindowsError);

            return;

        }



        if (matches.Count == 0)

        {

            WriteFindResult(

                0,

                0,

                "EnumWindows found no visible Cursor.exe window with the exact title from cursor --status.");

            return;

        }



        WriteFindResult(matches.Count, matches[0], null);

    }



    private static void FocusArgument(string handle)

    {

        long parsed;

        if (!Int64.TryParse(

            handle,

            NumberStyles.Integer,

            CultureInfo.InvariantCulture,

            out parsed))

        {

            WriteFocusResult(

                false,

                false,

                "The captured Cursor window handle is invalid.",

                0);

            return;

        }



        int status;

        int win32Error;

        string detail;

        Focus(parsed, out status, out win32Error, out detail);

        for (int attempt = 0; attempt < 2 && status == 0; attempt++)

        {

            Thread.Sleep(75);

            Focus(parsed, out status, out win32Error, out detail);

        }

        WriteFocusResult(

            status >= 0,

            status == 1,

            status < 0

                ? detail ?? "The captured Cursor window handle is no longer valid."

                : status == 0

                    ? detail ?? "SetForegroundWindow did not activate the target window."

                    : null,

            status == 0 ? win32Error : 0);

    }



    // -1 means stale HWND, 0 means activation denied, 1 means focused.

    private static void Focus(

        long handle,

        out int status,

        out int win32Error,

        out string detail)

    {

        status = 0;

        win32Error = 0;

        detail = null;



        if (handle <= 0)

        {

            status = -1;

            detail = "The window handle is not positive.";

            return;

        }

        IntPtr hwnd = new IntPtr(handle);

        if (!IsWindow(hwnd))

        {

            status = -1;

            win32Error = Marshal.GetLastWin32Error();

            detail = "IsWindow returned false for the handle.";

            return;

        }



        uint ignored;

        uint targetThread = GetWindowThreadProcessId(hwnd, out ignored);

        IntPtr foreground = GetForegroundWindow();

        uint foregroundThread = foreground == IntPtr.Zero

            ? 0

            : GetWindowThreadProcessId(foreground, out ignored);

        uint currentThread = GetCurrentThreadId();

        bool attachedForeground = false;

        bool attachedTarget = false;



        try

        {

            if (foregroundThread != 0 && foregroundThread != currentThread)

            {

                attachedForeground = AttachThreadInput(

                    currentThread,

                    foregroundThread,

                    true);

                if (!attachedForeground)

                {

                    win32Error = Marshal.GetLastWin32Error();

                    detail = AppendDetail(

                        detail,

                        "AttachThreadInput(foreground) failed: " +

                        DescribeWin32Error(win32Error));

                }

            }

            if (

                targetThread != 0 &&

                targetThread != currentThread &&

                targetThread != foregroundThread)

            {

                attachedTarget = AttachThreadInput(

                    currentThread,

                    targetThread,

                    true);

                if (!attachedTarget)

                {

                    int attachTargetError = Marshal.GetLastWin32Error();

                    detail = AppendDetail(

                        detail,

                        "AttachThreadInput(target) failed: " +

                        DescribeWin32Error(attachTargetError));

                    if (win32Error == 0)

                    {

                        win32Error = attachTargetError;

                    }

                }

            }



            if (IsIconic(hwnd))

            {

                if (!ShowWindowAsync(hwnd, SwRestore))

                {

                    int restoreError = Marshal.GetLastWin32Error();

                    detail = AppendDetail(

                        detail,

                        "ShowWindowAsync(SW_RESTORE) failed: " +

                        DescribeWin32Error(restoreError));

                    if (win32Error == 0)

                    {

                        win32Error = restoreError;

                    }

                }

            }

            if (!BringWindowToTop(hwnd))

            {

                int bringError = Marshal.GetLastWin32Error();

                detail = AppendDetail(

                    detail,

                    "BringWindowToTop failed: " +

                    DescribeWin32Error(bringError));

                if (win32Error == 0)

                {

                    win32Error = bringError;

                }

            }

            SetActiveWindow(hwnd);

            bool requested = SetForegroundWindow(hwnd);

            if (requested || GetForegroundWindow() == hwnd)

            {

                status = 1;

                return;

            }



            win32Error = Marshal.GetLastWin32Error();

            detail = AppendDetail(

                detail,

                "SetForegroundWindow returned false: " +

                DescribeWin32Error(win32Error));

            status = 0;

        }

        finally

        {

            if (attachedTarget)

            {

                AttachThreadInput(currentThread, targetThread, false);

            }

            if (attachedForeground)

            {

                AttachThreadInput(currentThread, foregroundThread, false);

            }

        }

    }



    private static string AppendDetail(string existing, string next)

    {

        if (String.IsNullOrEmpty(existing))

        {

            return next;

        }

        return existing + " " + next;

    }



    private static void WriteFindResult(

        int matchCount,

        long handle,

        string message)

    {

        Console.WriteLine(

            "{\"ok\":true,\"matchCount\":" +

            matchCount.ToString(CultureInfo.InvariantCulture) +

            ",\"handle\":" +

            (handle > 0

                ? JsonString(handle.ToString(CultureInfo.InvariantCulture))

                : "null") +

            (message == null

                ? string.Empty

                : ",\"message\":" + JsonString(message)) +

            "}");

    }



    private static void WriteFailure(string message, int win32ErrorCode = 0)

    {

        Console.WriteLine(

            "{\"ok\":false,\"message\":" +

            JsonString(message) +

            (win32ErrorCode == 0

                ? string.Empty

                : ",\"win32ErrorCode\":" +

                  win32ErrorCode.ToString(CultureInfo.InvariantCulture) +

                  ",\"win32ErrorMessage\":" +

                  JsonString(DescribeWin32Error(win32ErrorCode))) +

            "}");

    }



    private static void WriteFocusResult(

        bool valid,

        bool focused,

        string message,

        int win32ErrorCode)

    {

        Console.WriteLine(

            "{\"ok\":true,\"valid\":" +

            (valid ? "true" : "false") +

            ",\"focused\":" +

            (focused ? "true" : "false") +

            ",\"message\":" +

            JsonString(message) +

            (win32ErrorCode == 0

                ? string.Empty

                : ",\"win32ErrorCode\":" +

                  win32ErrorCode.ToString(CultureInfo.InvariantCulture) +

                  ",\"win32ErrorMessage\":" +

                  JsonString(DescribeWin32Error(win32ErrorCode))) +

            "}");

    }



    private static string DescribeWin32Error(int errorCode)

    {

        if (errorCode == 0)

        {

            return "no Win32 error code was reported";

        }



        StringBuilder buffer = new StringBuilder(512);

        int length = FormatMessage(

            FormatMessageFromSystem | FormatMessageIgnoreInserts,

            IntPtr.Zero,

            errorCode,

            0,

            buffer,

            buffer.Capacity,

            IntPtr.Zero);

        if (length == 0)

        {

            return "Win32 error 0x" +

                errorCode.ToString("X8", CultureInfo.InvariantCulture);

        }

        return buffer.ToString().Trim();

    }



    private static string JsonString(string value)

    {

        if (value == null)

        {

            return "null";

        }



        StringBuilder result = new StringBuilder(value.Length + 2);

        result.Append('"');

        foreach (char character in value)

        {

            switch (character)

            {

                case '"':

                    result.Append("\\\"");

                    break;

                case '\\':

                    result.Append("\\\\");

                    break;

                case '\b':

                    result.Append("\\b");

                    break;

                case '\f':

                    result.Append("\\f");

                    break;

                case '\n':

                    result.Append("\\n");

                    break;

                case '\r':

                    result.Append("\\r");

                    break;

                case '\t':

                    result.Append("\\t");

                    break;

                default:

                    if (character < 0x20)

                    {

                        result.Append("\\u");

                        result.Append(

                            ((int)character).ToString(

                                "x4",

                                CultureInfo.InvariantCulture));

                    }

                    else

                    {

                        result.Append(character);

                    }

                    break;

            }

        }

        result.Append('"');

        return result.ToString();

    }

}


