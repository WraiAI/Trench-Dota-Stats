' Starts the Trench Dota Stats server (if it is not already running) and opens it in the browser.
' To stop the server, close the minimized "Trench Dota Stats server" window.
Option Explicit
Dim sh, fso, dir, url, i
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
url = "http://localhost:5177"

Function Up()
  Dim h
  Up = False
  On Error Resume Next
  Set h = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  h.setTimeouts 1000, 1000, 1000, 1000
  h.open "GET", url & "/api/status", False
  h.send
  If Err.Number = 0 Then
    If h.status = 200 Then Up = True
  End If
  On Error GoTo 0
End Function

If Not Up() Then
  sh.CurrentDirectory = dir
  sh.Run "cmd /c title Trench Dota Stats server && node server.js --no-open", 7, False
  For i = 1 To 60
    WScript.Sleep 500
    If Up() Then Exit For
  Next
End If

If Up() Then
  sh.Run url
Else
  MsgBox "The server did not start. Check that Node.js is installed, then try again.", 48, "Trench Dota Stats"
End If
