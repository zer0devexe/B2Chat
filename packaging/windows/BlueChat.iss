; Instalador de B2Chat para Windows (Inno Setup 6)
; Compilar: iscc /DAppVersion=1.3.3 /DStageDir=<carpeta de stage-app.sh> /DOutputDir=<salida> BlueChat.iss
; Se instala para el usuario actual (sin permisos de administrador) y los datos quedan en %APPDATA%\BlueChat.

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef StageDir
  #define StageDir "..\..\dist\stage"
#endif
#ifndef OutputDir
  #define OutputDir "..\..\dist"
#endif

[Setup]
AppId={{6E8B7C31-4F0A-4C2D-9B57-5A3E2C1D0F42}
AppName=B2Chat
AppVersion={#AppVersion}
AppVerName=B2Chat {#AppVersion}
AppPublisher=lizasodev
AppPublisherURL=https://github.com/zer0devexe/B2Chat
AppSupportURL=https://github.com/zer0devexe/B2Chat/issues
AppUpdatesURL=https://github.com/zer0devexe/B2Chat/releases
DefaultDirName={localappdata}\Programs\BlueChat
DefaultGroupName=BlueChat
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir={#OutputDir}
OutputBaseFilename=B2Chat-Setup-{#AppVersion}-x64
SetupIconFile=bluechat.ico
UninstallDisplayIcon={app}\bluechat.ico
LicenseFile={#StageDir}\app\LICENSE
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes

[Languages]
Name: "es"; MessagesFile: "compiler:Languages\Spanish.isl"
Name: "en"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Crear un acceso directo en el escritorio"; GroupDescription: "Accesos directos:"
Name: "autostart"; Description: "Iniciar B2Chat al encender el equipo (minimizado)"; GroupDescription: "Arranque:"; Flags: unchecked

[InstallDelete]
; Accesos directos con el nombre anterior de la app
Type: files; Name: "{group}\BlueChat.lnk"
Type: files; Name: "{group}\Desinstalar BlueChat.lnk"
Type: files; Name: "{autodesktop}\BlueChat.lnk"
Type: files; Name: "{userstartup}\BlueChat.lnk"
; Al actualizar, quitar la versión anterior entera para que no queden dependencias viejas
Type: filesandordirs; Name: "{app}\app"
Type: filesandordirs; Name: "{app}\runtime"

[Files]
Source: "{#StageDir}\app\*"; DestDir: "{app}\app"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#StageDir}\runtime\*"; DestDir: "{app}\runtime"; Flags: ignoreversion recursesubdirs
Source: "BlueChat.cmd"; DestDir: "{app}"; Flags: ignoreversion
Source: "claude-login.cmd"; DestDir: "{app}"; Flags: ignoreversion
Source: "bluechat.ico"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\B2Chat"; Filename: "{app}\BlueChat.cmd"; WorkingDir: "{app}"; IconFilename: "{app}\bluechat.ico"; Comment: "Abrir B2Chat"
Name: "{group}\Vincular cuenta de Claude"; Filename: "{app}\claude-login.cmd"; WorkingDir: "{app}"; IconFilename: "{app}\bluechat.ico"
Name: "{group}\Configuración (.env)"; Filename: "{win}\notepad.exe"; Parameters: """{userappdata}\BlueChat\.env"""
Name: "{group}\Carpeta de datos"; Filename: "{userappdata}\BlueChat"
Name: "{group}\Desinstalar B2Chat"; Filename: "{uninstallexe}"
Name: "{autodesktop}\B2Chat"; Filename: "{app}\BlueChat.cmd"; WorkingDir: "{app}"; IconFilename: "{app}\bluechat.ico"; Tasks: desktopicon
Name: "{userstartup}\B2Chat"; Filename: "{app}\BlueChat.cmd"; Parameters: "--background"; WorkingDir: "{app}"; IconFilename: "{app}\bluechat.ico"; Flags: runminimized; Tasks: autostart

[Run]
; El .env se crea al instalar para que el acceso «Configuración» funcione desde el primer momento
Filename: "{cmd}"; Parameters: "/c if not exist ""{userappdata}\BlueChat"" mkdir ""{userappdata}\BlueChat"" & if not exist ""{userappdata}\BlueChat\.env"" copy /y ""{app}\app\.env.example"" ""{userappdata}\BlueChat\.env"""; Flags: runhidden
Filename: "{app}\claude-login.cmd"; Description: "Vincular mi cuenta de Claude ahora"; Flags: postinstall unchecked shellexec
Filename: "{app}\BlueChat.cmd"; Description: "Abrir B2Chat"; Flags: postinstall nowait skipifsilent shellexec

[UninstallDelete]
; Las conversaciones, usuarios y el .env (en %APPDATA%\BlueChat) se conservan al desinstalar
Type: filesandordirs; Name: "{app}\app"
Type: filesandordirs; Name: "{app}\runtime"
