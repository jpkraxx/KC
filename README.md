<p align="center">
  <img src="assets/icon.png" alt="" width="128" height="128">
</p>

<h1 align="center">KogerConnect</h1>

<p align="center"><b>SSH och RDP på ett ställe.</b><br>
Samla alla dina maskiner i ett koger och anslut med ett klick.</p>

**In English:** KC – KogerConnect is a multitool to handle SSH and RDP to your favorite servers. It is a stand-alone app for Windows, with builds for Linux and macOS, and imports hosts from OpenSSH, WSL, PuTTY and mRemoteNG. The user interface is in Swedish.

Extra features:
- Certificates
- Passwords
- Browse and transfer files
- Multiple windows side by side

![Flikar och snabbmeny](docs/flikar.png)

## Det här kan appen

**Anslutningar**
- SSH-terminal och Windows fjärrskrivbord (RDP) i samma fönster, i flikar och i delade rutor.
- Hoppvärdar och portvidarebefordran för SSH.
- Logga ut från servern med höger musknapp på fliken eller maskinen, även när du inte är ansluten.
- Skriv samma sak i alla rutor i en flik samtidigt.
- Sparade kommandon och sökning i terminalen.

**Maskinlistan**
- Import från OpenSSH, WSL, PuTTY, mRemoteNG och `.rdp`-filer. Inget ändras i de andra programmen.
- Grupper i flera nivåer, som i mRemoteNG.
- Inloggning på översta nivån eller per grupp, som maskinerna under ärver.
- Grupper och enskilda maskiner kan märkas som produktion eller test. Produktion får röd ram, och appen frågar innan sparade kommandon körs.
- Export till SSH-config för WSL och Linux, hela listan eller en grupp.
- Säkerhetskopia av listan, utan lösenord.

**Filer**
- Bläddra på servern bredvid den egna datorn, och dra och släpp åt båda hållen.

**Verktyg**
- Skapa lösenord och SSH-nycklar.
- Skapa TLS-certifikat: ansökan (CSR) eller självsignerat.
- Skapa PFX-filer av nyckel och certifikat. Läser även `.p7b`.

**Utseende**
- Flera teman, ljusa och mörka. Alla rutor går att göra större och mindre.

![Två fjärrskrivbord bredvid varandra](docs/rdp.png)

## Installera

Hämta den senaste versionen under [Releases](https://github.com/jpkraxx/KC/releases/latest), eller bygg själv, se nedan. Allt som behövs ingår i Windows-versionerna, så inget annat behöver installeras.

| System | Fil | Kommentar |
|---|---|---|
| Windows | `KogerConnect-Setup-<version>.exe` | Installeras för din användare, utan adminrättigheter |
| Windows | `KogerConnect-Portabel-<version>.zip` | Packa upp och starta. Maskiner och inställningar sparas i din Windows-profil |
| Debian, Ubuntu, Mint | `kogerconnect_<version>_amd64.deb` | Hamnar i programmenyn |
| Annan Linux | `KogerConnect-Linux-<version>.tar.gz` | Läs `LÄS-MIG.txt` i paketet |
| Mac | `KogerConnect-Mac-Apple-…` eller `-Intel-<version>.tar.gz` | Inte signerad av Apple, läs `LÄS-MIG.txt` i paketet |

Appen är inte kodsignerad, så Windows SmartScreen kan varna vid installationen. Jämför filens SHA-256 med `SHA256SUMS.txt`:

```powershell
Get-FileHash .\KogerConnect-Setup-*.exe
```

Linux- och Mac-paketen byggs automatiskt men är **inte provkörda** än.

Appen hette tidigare SSH-hanteraren. I Windows tar den över maskiner, lösenord och inställningar från den gamla versionen vid första starten.

### Uppdatera

Välj **Hjälp → Sök efter uppdateringar**. Den installerade Windows-versionen hämtar och installerar den nya själv. Den portabla versionen samt Linux och Mac visar vägen till nedladdningssidan. Version 0.14.0 och äldre saknar adressen och behöver uppdateras för hand en gång.

## Kom igång

1. Starta appen och välj **Sök efter maskiner**, eller lägg till en med **Ny maskin**.
2. Dubbelkolla fingeravtrycket första gången du ansluter till en server och godkänn det.
3. Högerklicka på flikar, rutor, maskiner, grupper och filer för fler val. I terminalen: Skift och högerklick.

| Kortkommando | Gör |
|---|---|
| Ctrl+K (i terminalen Ctrl+Skift+K) | Sök maskin |
| Ctrl+Tab, Ctrl+Skift+Tab | Nästa eller förra fliken |
| Ctrl+Skift+D | Ny ruta bredvid |
| Ctrl+Skift+E | Ny ruta under |
| Ctrl+Skift+B | Filer på servern |
| Ctrl+Skift+P | Sparade kommandon |
| Ctrl+Skift+F | Sök i terminalen |
| Ctrl och + eller - | Större eller mindre text |

I en RDP-ruta går tangenterna till servern, utom Ctrl+Tab när flera flikar är öppna. Ctrl+Skift+K tar dig till maskinlistan.

## Säkerhet

- Lösenord och nyckelkopior krypteras med operativsystemets skydd (DPAPI i Windows, nyckelring i Linux och Mac). Finns ingen riktig nyckelring i Linux sparas inga lösenord.
- Serverns nyckel eller certifikat måste godkännas första gången, och appen varnar om det ändras. Ett ärvt lösenord skickas aldrig till en ny eller ändrad server utan ditt godkännande.
- Gränssnittet körs isolerat i en sandlåda utan åtkomst till filer och system. RDP öppnar ingen lokal port.
- Skapade lösenord rensas ur urklipp efter en minut. Windows urklippshistorik (Win+V) kan ändå ha sparat dem.
- Uppdateringar är signerade med Ed25519, och en ändrad fil avvisas. Appen kontaktar GitHub bara när du själv väljer **Hjälp → Sök efter uppdateringar**.

## Begränsningar

- RDP saknar stöd för RD Gateway, Kerberos, ljud, skrivare och filöverföring.
- Gränssnittet finns bara på svenska.

## Användarvillkor

KogerConnect är gratis och tillhandahålls i befintligt skick, utan garantier. Du använder appen på egen risk och ansvarar själv för att du har rätt att ansluta till servrarna och för det du gör på dem. Hela texten finns i [VILLKOR.txt](assets/VILLKOR.txt), godkänns första gången appen startas och ligger sedan under **Hjälp → Användarvillkor**.

*KogerConnect is provided free of charge, "as is" and without warranty of any kind. You use it at your own risk.*

## Bygga själv

Du behöver Node.js (byggs med version 26).

```powershell
npm ci
npm start
npm test
```

`npm run build` skapar alla paket i `dist/` och körs i Windows. Då behövs också:

- NSIS uppackat i `.tools/nsis`
- Electron för Linux och Mac, hämtas med `node scripts/fetch-electron.js`
- en egen Ed25519-nyckel för uppdateringar i `~/.ssh-hanteraren/update-private.pem`, eller en annan sökväg i `SSHH_SIGN_KEY`. Den publika delen ska stå i `src/update-config.json`, tillsammans med adressen till dina egna uppdateringar.

## Byggd med

[Electron](https://www.electronjs.org/), [ssh2](https://github.com/mscdex/ssh2), [xterm.js](https://xtermjs.org/) och [IronRDP](https://github.com/Devolutions/IronRDP). Licenstexterna följer med i varje paket.

---

<sub>PP – Pilen Productions</sub>
