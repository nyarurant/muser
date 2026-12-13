# muser service mode: run the Muser Server before anyone signs in to Windows (opt-in).
# Run elevated by `muser service install` / `muser service uninstall` (src/server/service.js).
#
# Install:
#   - a local account (default MuserSvc) with a random password nobody keeps, hidden from the
#     sign-in screen, member of Users only, allowed to log on as a batch job and denied
#     interactive / remote-desktop logon;
#   - Modify on the signed-in user's profile folder for that account (muser, Claude Code, Codex
#     and agy all keep their logins and history there; the server runs on that profile);
#   - a scheduled task "muser-service" that starts the Muser Server as that account at boot
#     (the start script sets USERPROFILE / HOME / LOCALAPPDATA / APPDATA to the user's).
# Uninstall: removes the task, the rights and the folder access; -RemoveAccount also deletes the
# account. Nothing else of the user's is changed.
param(
    [Parameter(Mandatory = $true)][ValidateSet('Install', 'Uninstall')][string]$Action,
    [Parameter(Mandatory = $true)][string]$UserProfile,
    [string]$Account = 'MuserSvc',
    [string]$StartCmd = '',
    [string]$TaskName = 'muser-service',
    [string]$ResultFile = '',
    [switch]$RemoveAccount
)
$ErrorActionPreference = 'Stop'
$Marker = 'Managed muser pre-sign-in service account.'
$Rights = @('SeBatchLogonRight', 'SeDenyInteractiveLogonRight', 'SeDenyRemoteInteractiveLogonRight')

function Write-Result([string]$Status, [string]$Message) {
    if ($ResultFile) { [IO.File]::WriteAllText($ResultFile, (@{status = $Status; message = $Message} | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false)) }
}

function Initialize-Lsa {
    if ('MuserService.Lsa' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
namespace MuserService {
  public static class Lsa {
    [StructLayout(LayoutKind.Sequential)] struct OBJ { public UInt32 Length; public IntPtr Root; public IntPtr Name; public UInt32 Attr; public IntPtr Sd; public IntPtr Qos; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct USTR { public UInt16 Length; public UInt16 MaximumLength; public IntPtr Buffer; }
    [DllImport("advapi32.dll")] static extern UInt32 LsaOpenPolicy(IntPtr system, ref OBJ attrs, UInt32 access, out IntPtr policy);
    [DllImport("advapi32.dll")] static extern UInt32 LsaAddAccountRights(IntPtr policy, IntPtr sid, [In] USTR[] rights, UInt32 count);
    [DllImport("advapi32.dll")] static extern UInt32 LsaRemoveAccountRights(IntPtr policy, IntPtr sid, [MarshalAs(UnmanagedType.Bool)] bool all, [In] USTR[] rights, UInt32 count);
    [DllImport("advapi32.dll")] static extern UInt32 LsaNtStatusToWinError(UInt32 status);
    [DllImport("advapi32.dll")] static extern UInt32 LsaClose(IntPtr policy);
    public static void Change(string sidValue, string[] rights, bool add) {
      OBJ a = new OBJ(); a.Length = (UInt32)Marshal.SizeOf(typeof(OBJ));
      IntPtr policy; UInt32 st = LsaOpenPolicy(IntPtr.Zero, ref a, 0x10 | 0x800, out policy);
      if (st != 0) throw new Win32Exception((int)LsaNtStatusToWinError(st));
      SecurityIdentifier sid = new SecurityIdentifier(sidValue);
      byte[] bytes = new byte[sid.BinaryLength]; sid.GetBinaryForm(bytes, 0);
      GCHandle h = GCHandle.Alloc(bytes, GCHandleType.Pinned);
      USTR[] s = new USTR[rights.Length];
      try {
        for (int i = 0; i < rights.Length; i++) { s[i].Buffer = Marshal.StringToHGlobalUni(rights[i]); s[i].Length = (UInt16)(rights[i].Length * 2); s[i].MaximumLength = (UInt16)(s[i].Length + 2); }
        st = add ? LsaAddAccountRights(policy, h.AddrOfPinnedObject(), s, (UInt32)s.Length) : LsaRemoveAccountRights(policy, h.AddrOfPinnedObject(), false, s, (UInt32)s.Length);
        if (!add && LsaNtStatusToWinError(st) == 2) return;
        if (st != 0) throw new Win32Exception((int)LsaNtStatusToWinError(st));
      } finally {
        for (int i = 0; i < s.Length; i++) if (s[i].Buffer != IntPtr.Zero) Marshal.FreeHGlobal(s[i].Buffer);
        h.Free(); LsaClose(policy);
      }
    }
  }
}
'@
}

function New-RandomPassword {
    $bytes = New-Object byte[] 30
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    # Upper, lower, digit and symbol guaranteed for the local password policy.
    return [Convert]::ToBase64String($bytes).TrimEnd('=') + 'aZ9!'
}

function Set-FolderAccess([string]$Path, [string]$Sid, [bool]$Grant) {
    if (-not (Test-Path -LiteralPath $Path -PathType Container)) { return }
    $sidObj = [Security.Principal.SecurityIdentifier]::new($Sid)
    $acl = Get-Acl -LiteralPath $Path
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($sidObj, [Security.AccessControl.FileSystemRights]::Modify,
        [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit', [Security.AccessControl.PropagationFlags]::None,
        [Security.AccessControl.AccessControlType]::Allow)
    if ($Grant) { $acl.AddAccessRule($rule) } else { [void]$acl.RemoveAccessRuleAll($rule) }
    Set-Acl -LiteralPath $Path -AclObject $acl
}

try {
    if ($Action -eq 'Install') {
        if (-not $StartCmd -or -not (Test-Path -LiteralPath $StartCmd -PathType Leaf)) { throw "start script not found: $StartCmd" }
        $password = New-RandomPassword
        $secure = ConvertTo-SecureString $password -AsPlainText -Force
        $user = Get-LocalUser -Name $Account -ErrorAction SilentlyContinue
        if ($user -and [string]$user.Description -ne $Marker) { throw "A local account named '$Account' already exists and was not made by muser. Choose another name (--account)." }
        if ($user) { Set-LocalUser -Name $Account -Password $secure }
        else { $user = New-LocalUser -Name $Account -Password $secure -AccountNeverExpires -PasswordNeverExpires -UserMayNotChangePassword -Description $Marker }
        $usersGroup = Get-LocalGroup -SID ([Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'))
        if (-not (Get-LocalGroupMember -Group $usersGroup -ErrorAction SilentlyContinue | Where-Object { $_.SID.Value -eq $user.SID.Value })) { Add-LocalGroupMember -Group $usersGroup -Member $user }
        # Hidden from the sign-in screen.
        $hide = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'
        if (-not (Test-Path $hide)) { New-Item -Path $hide -Force | Out-Null }
        New-ItemProperty -Path $hide -Name $Account -Value 0 -PropertyType DWord -Force | Out-Null
        Initialize-Lsa
        [MuserService.Lsa]::Change($user.SID.Value, $Rights, $true)
        Set-FolderAccess $UserProfile $user.SID.Value $true
        $actionObj = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\cmd.exe" -Argument ('/d /c "' + $StartCmd + '"') -WorkingDirectory $UserProfile
        $trigger = New-ScheduledTaskTrigger -AtStartup
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
            -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
        Register-ScheduledTask -TaskName $TaskName -TaskPath '\' -Action $actionObj -Trigger $trigger -Settings $settings `
            -User ("$env:COMPUTERNAME\$Account") -Password $password -RunLevel Limited -Force | Out-Null
        $password = $null
        Write-Result 'installed' "account=$Account task=$TaskName"
    } else {
        $task = Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue
        if ($task) { Stop-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName $TaskName -TaskPath '\' -Confirm:$false }
        $user = Get-LocalUser -Name $Account -ErrorAction SilentlyContinue
        if ($user -and [string]$user.Description -eq $Marker) {
            Initialize-Lsa
            [MuserService.Lsa]::Change($user.SID.Value, $Rights, $false)
            Set-FolderAccess $UserProfile $user.SID.Value $false
            if ($RemoveAccount) {
                Remove-LocalUser -Name $Account
                Remove-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList' -Name $Account -ErrorAction SilentlyContinue
            }
        }
        Write-Result 'uninstalled' "task=$TaskName"
    }
} catch {
    Write-Result 'failed' $_.Exception.Message
    exit 1
}
