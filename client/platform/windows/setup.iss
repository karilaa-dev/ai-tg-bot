[Setup]
AppId=AI-KaRiLaA-Client
AppName=AI KaRiLaA
AppVersion={#Version}
DefaultDirName={localappdata}\Programs\AI KaRiLaA
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayIcon={app}\AI KaRiLaA.exe
SetupIconFile={#Icon}
Compression=lzma2/fast
SolidCompression=yes
WizardStyle=modern
DisableProgramGroupPage=yes
OutputBaseFilename=ai-karilaa-windows-x64-setup
OutputDir={#Destination}

[Files]
Source: "{#Files}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs

[Icons]
Name: "{userprograms}\AI KaRiLaA"; Filename: "{app}\AI KaRiLaA.exe"

[Run]
Filename: "{app}\AI KaRiLaA.exe"; Description: "Connect this computer"; Flags: nowait postinstall skipifsilent runasoriginaluser

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueName: "AI KaRiLaA"; Flags: dontcreatekey uninsdeletevalue
Root: HKCU; Subkey: "Software\AI Karilaa"; Flags: uninsdeletekey
