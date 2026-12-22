// Console-free host for tools/Launch-Wayfarer.ps1.
//
// powershell.exe is a console-subsystem binary: Windows allocates and shows its
// console before -WindowStyle Hidden can act, so a shortcut or scheduled task
// that runs it directly flashes a black window (PowerShell/PowerShell#3028; the
// fix, PR #27111, is unmerged and Windows 11 24H2-only). wscript.exe is a GUI
// subsystem host with no console at all, and WshShell.Run with window style 0
// starts PowerShell hidden from the first instruction. JScript under wscript is
// not covered by Microsoft's VBScript deprecation.
//
// Usage (arguments are passed straight through to the .ps1):
//   wscript.exe //B //Nologo "C:\dev\wayfarer\tools\Launch-Wayfarer.js"
//   wscript.exe //B //Nologo "C:\dev\wayfarer\tools\Launch-Wayfarer.js" -NoBrowser
var shell = new ActiveXObject('WScript.Shell');
var fso = new ActiveXObject('Scripting.FileSystemObject');
var here = fso.GetParentFolderName(WScript.ScriptFullName);
var powershell = shell.ExpandEnvironmentStrings('%SystemRoot%') + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
var script = fso.BuildPath(here, 'Launch-Wayfarer.ps1');
var passthrough = '';
for (var i = 0; i < WScript.Arguments.length; i++) {
  passthrough += ' ' + WScript.Arguments(i);
}
var command = '"' + powershell + '" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + script + '"' + passthrough;
// 0 = hidden window; true = wait, so the wrapper's exit code reaches the caller
// (Task Scheduler records it as the last run result).
WScript.Quit(shell.Run(command, 0, true));
