Option Explicit

Dim fso, shell, scriptDir, projectDir, nodeExe, cmd, i
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
projectDir = fso.GetParentFolderName(scriptDir)
shell.CurrentDirectory = projectDir

Dim candidates
nodeExe = ""
candidates = Array( _
    shell.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\nodejs\node.exe", _
    "C:\Users\bo2lz\.unsloth\node\node.exe" _
)
For i = 0 To UBound(candidates)
    If fso.FileExists(candidates(i)) Then
        nodeExe = candidates(i)
        Exit For
    End If
Next

Function IsServerRunning()
    On Error Resume Next
    Dim http
    Set http = CreateObject("WinHttp.WinHttpRequest.5.1")
    http.SetTimeouts 500, 500, 500, 500
    http.Open "GET", "http://127.0.0.1:3002/", False
    http.Send
    IsServerRunning = False
    If Err.Number = 0 Then
        If http.Status = 200 Then IsServerRunning = True
    End If
    Err.Clear
    On Error GoTo 0
End Function

If Not IsServerRunning() Then
    If fso.FileExists(nodeExe) Then
        cmd = """" & nodeExe & """ """ & projectDir & "\tools\admin-server.js"""
    Else
        cmd = "cmd /c npm run admin"
    End If

    shell.Run cmd, 0, False

    For i = 1 To 20
        WScript.Sleep 250
        If IsServerRunning() Then Exit For
    Next
End If

shell.Run "http://localhost:3002", 1, False
