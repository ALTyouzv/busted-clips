// Busted — turns "which program was in front" into a short game name for
// naming clips (e.g. "VALORANT-Win64-Shipping.exe" -> "Valorant").
// Unknown programs fall back to a tidy version of the window title.

const KNOWN = {
  'valorant-win64-shipping.exe': 'Valorant',
  'cs2.exe': 'CS2',
  'csgo.exe': 'CS GO',
  'fortniteclient-win64-shipping.exe': 'Fortnite',
  'r5apex.exe': 'Apex Legends',
  'r5apex_dx12.exe': 'Apex Legends',
  'rocketleague.exe': 'Rocket League',
  'league of legends.exe': 'League of Legends',
  'overwatch.exe': 'Overwatch',
  'gta5.exe': 'GTA V',
  'gta5_enhanced.exe': 'GTA V',
  'rdr2.exe': 'Red Dead 2',
  'minecraft.windows.exe': 'Minecraft',
  'robloxplayerbeta.exe': 'Roblox',
  'fifa23.exe': 'FIFA', 'fc24.exe': 'EA FC', 'fc25.exe': 'EA FC', 'fc26.exe': 'EA FC',
  'cod.exe': 'Call of Duty', 'cod24-cod.exe': 'Call of Duty', 'blackops6.exe': 'Call of Duty',
  'eldenring.exe': 'Elden Ring',
  'dota2.exe': 'Dota 2',
  'tslgame.exe': 'PUBG',
  'rainbowsix.exe': 'Rainbow Six', 'rainbowsix_vulkan.exe': 'Rainbow Six',
  'deadlock.exe': 'Deadlock',
  'marvel-win64-shipping.exe': 'Marvel Rivals',
  'pathofexile.exe': 'Path of Exile', 'pathofexile_x64.exe': 'Path of Exile',
  'fallguys_client_game.exe': 'Fall Guys',
  'among us.exe': 'Among Us',
  'brawlhalla.exe': 'Brawlhalla',
  'bf2042.exe': 'Battlefield', 'bf6.exe': 'Battlefield',
  'helldivers2.exe': 'Helldivers 2',
  'thefinals.exe': 'The Finals', 'discovery.exe': 'The Finals',
  'cyberpunk2077.exe': 'Cyberpunk 2077',
  'witcher3.exe': 'Witcher 3',
  'bioshockhd.exe': 'BioShock', 'bioshock.exe': 'BioShock',
  // more games (exe names checked in their install folders)
  'hades.exe': 'Hades',
  'crimeboss.exe': 'Crime Boss', 'crimeboss-win64-shipping.exe': 'Crime Boss',
  'doomx64.exe': 'DOOM', 'doomx64vk.exe': 'DOOM',
  'deadzonesteam.exe': 'Deadzone Rogue', 'deadzonesteam-win64-shipping.exe': 'Deadzone Rogue',
  'dyinglightgame_thebeast_x64_rwdi.exe': 'Dying Light The Beast',
  'fm.exe': 'Football Manager',
  'moonlighter.exe': 'Moonlighter',
  'pummelparty.exe': 'Pummel Party',
  'remnant.exe': 'Remnant', 'remnant-win64-shipping.exe': 'Remnant',
  'isaac-ng.exe': 'Isaac',
};

// Programs that are never "the game" (you were on the desktop, in Discord...).
const NOT_GAMES = new Set(['explorer.exe', 'discord.exe', 'discordptb.exe', 'discordcanary.exe', 'busted.exe', 'electron.exe',
  'chrome.exe', 'msedge.exe', 'firefox.exe', 'opera.exe', 'brave.exe', 'spotify.exe', 'steam.exe', 'steamwebhelper.exe',
  'epicgameslauncher.exe', 'battle.net.exe', 'riotclientux.exe', 'riotclientservices.exe', 'searchhost.exe', 'shellexperiencehost.exe',
  'startmenuexperiencehost.exe', 'applicationframehost.exe', 'taskmgr.exe', 'code.exe', 'windowsterminal.exe', 'cmd.exe',
  'powershell.exe', 'whatsapp.exe', 'telegram.exe', 'obs64.exe', 'medal.exe', 'lockapp.exe', 'vlc.exe', 'notepad.exe',
  // more everyday apps (chat, AI, office, launchers, tools) that would otherwise name a clip
  'claude.exe', 'chatgpt.exe', 'codex.exe', 'slack.exe', 'teams.exe', 'ms-teams.exe', 'notion.exe', 'obsidian.exe',
  'whatsapp.root.exe', 'olk.exe', 'outlook.exe', 'winword.exe', 'excel.exe', 'powerpnt.exe', 'onenote.exe',
  'nvidia app.exe', 'nvcontainer.exe', 'armourycrate.exe', 'upc.exe', 'ubisoftconnect.exe', 'eadesktop.exe', 'ealauncher.exe',
  'curseforge.exe', 'minecraftlauncher.exe', 'xboxpcapp.exe', 'gamebar.exe', 'overwolf.exe', 'outplayed.exe', 'stremio.exe',
  'snippingtool.exe', 'screenclippinghost.exe', 'photos.exe', 'microsoft.photos.exe', 'clipchamp.exe', 'mspaint.exe',
  'winrar.exe', '7zfm.exe', 'mintty.exe', 'git-bash.exe', 'python.exe', 'pythonw.exe', 'node.exe', 'msedgewebview2.exe',
  'systemsettings.exe', 'textinputhost.exe', 'phoneexperiencehost.exe', 'calculatorapp.exe', 'usblcd.exe']);

function tidy(s) {
  return String(s || '')
    .replace(/\.exe$/i, '')
    .replace(/[-_ ](win64|win32|shipping|x64|dx1[12]|vulkan|client|game|launcher)\b/gi, ' ')
    .replace(/[^A-Za-z0-9 '&+.-]/g, ' ')
    .replace(/\s+/g, ' ').trim()
    .slice(0, 30).trim();
}

function gameName(exe, title) {
  exe = String(exe || '').toLowerCase().trim();
  if (!exe || NOT_GAMES.has(exe)) return null;
  if (KNOWN[exe]) return KNOWN[exe];
  if (exe === 'javaw.exe' || exe === 'java.exe') return /minecraft/i.test(title || '') ? 'Minecraft' : /slay the spire/i.test(title || '') ? 'Slay the Spire' : null;
  // A short, readable window title is usually the game's name; otherwise the program's name.
  const t = tidy(title);
  if (t && t.length >= 2 && t.length <= 30 && !/ - /.test(String(title))) return t;
  const e = tidy(exe);
  return e.length >= 2 ? e.charAt(0).toUpperCase() + e.slice(1) : null;
}

module.exports = { gameName };
