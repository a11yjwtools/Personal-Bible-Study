' Starts the Estudio Personal helper (server.js) in the background: no window, no browser.
' It is what makes the "Claude" chat work. Safe to run more than once: if the helper
' is already running on its port, the second copy simply exits.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
folder = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = folder
node = "node"
If fso.FileExists("C:\Program Files\nodejs\node.exe") Then node = """C:\Program Files\nodejs\node.exe"""
sh.Run "cmd /c " & node & " server.js", 0, False
