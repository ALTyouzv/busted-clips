# Busted - voice trigger. Listens (offline, with Windows' own English speech
# engine) for one phrase and prints a JSON line each time it hears speech.
param(
  [string]$Phrase = "clip that chat",
  [int]$ParentPid = 0
)
$ErrorActionPreference = 'Stop'
function Say($obj) { [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress)); [Console]::Out.Flush() }

try {
  Add-Type -AssemblyName System.Speech
} catch {
  Say @{ type = 'error'; code = 'no-speech'; msg = 'Windows speech is not available on this PC.' }; exit 2
}

$recs = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
$en = $recs | Where-Object { $_.Culture.Name -like 'en-*' } | Select-Object -First 1
if (-not $en) {
  $names = ($recs | ForEach-Object { $_.Culture.Name }) -join ', '
  Say @{ type = 'error'; code = 'no-english'; msg = "No English speech engine installed (found: $names)." }; exit 3
}

$eng = New-Object System.Speech.Recognition.SpeechRecognitionEngine($en)

# The phrase we want.
$gb = New-Object System.Speech.Recognition.GrammarBuilder
$gb.Culture = $en.Culture
$gb.Append($Phrase)
$trigger = New-Object System.Speech.Recognition.Grammar($gb)
$trigger.Name = 'trigger'
$eng.LoadGrammar($trigger)

# Everything else people say, so normal talk doesn't get forced into a match.
try {
  $other = New-Object System.Speech.Recognition.DictationGrammar
  $other.Name = 'other'
  $eng.LoadGrammar($other)
} catch { }

try {
  $eng.SetInputToDefaultAudioDevice()
} catch {
  Say @{ type = 'error'; code = 'no-mic'; msg = 'No microphone found for voice trigger.' }; exit 4
}

Say @{ type = 'ready'; culture = $en.Culture.Name; phrase = $Phrase }

$fails = 0
while ($true) {
  if ($ParentPid -gt 0 -and -not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) { exit 0 }
  try {
    $r = $eng.Recognize([TimeSpan]::FromSeconds(5))
    $fails = 0
  } catch {
    # One failure can be a hiccup; many in a row means the mic is gone. Say so
    # and quit, so Busted shows the problem instead of "Listening".
    $fails++
    if ($fails -ge 5) {
      Say @{ type = 'error'; code = 'listen-failed'; msg = "Voice trigger stopped hearing the mic: $($_.Exception.Message)" }
      exit 5
    }
    Start-Sleep -Seconds 2
    continue
  }
  if ($r -ne $null) {
    # Only whether it was the phrase leaves this script, never what else was said.
    $norm = { param($t) (($t.ToLower() -replace '[^a-z0-9 ]', '') -replace '\s+', ' ').Trim() }
    $match = ($r.Grammar.Name -eq 'trigger') -or ((& $norm $r.Text) -eq (& $norm $Phrase))
    Say @{ type = 'heard'; grammar = $r.Grammar.Name; match = [bool]$match; confidence = [Math]::Round($r.Confidence, 2) }
  }
}
