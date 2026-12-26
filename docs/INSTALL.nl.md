# Restream installeren

*English: [INSTALL.md](INSTALL.md)*

Restream installeer je op een van drie manieren. Alle drie eindigen hetzelfde: je ziet **het adres, de gebruikersnaam en het wachtwoord** van de eerste beheerder, en verder niets. Bij de eerste keer inloggen kies je je eigen wachtwoord en stel je tweestapsverificatie in.

| | Debian 13-server | Proxmox LXC-container | Appliance-ISO |
| --- | --- | --- | --- |
| Voor | Een VPS of een fysieke server | Een Proxmox VE 8.4- of 9-host | Elke VM (Proxmox, VMware, Hyper-V, VirtualBox) of een fysieke server |
| Hoe | `install.sh`, met een wizard | CT-template via **Download from URL**, of het hulpscript | ISO starten, een paar vragen beantwoorden, klaar; geen internet nodig tijdens de installatie |
| Updates en kanaal wisselen | In de console (Info › Updates) | Hetzelfde: de container is een gewone Restream-installatie | Hetzelfde |

Aanbevolen voor één 1080p50-stream naar meerdere platforms: 4 vCPU, 8 GB RAM, 80 GB schijf, 100 Mbps upload of meer.

## 1. Debian 13-server

Als root op een verse Debian 13 (trixie):

```bash
curl -fsSL https://raw.githubusercontent.com/rhisijmuiden/restream/main/deploy/install.sh | bash
```

Wil je het testkanaal voordat het op `main` staat, haal het script dan van de `test`-branch: `.../restream/test/deploy/install.sh`.

De wizard vraagt, in het Engels of Nederlands:

1. **Taal** van de installer.
2. **Domeinnaam**, bijvoorbeeld `restream.voorbeeld.nl`. Laat eerst een A-record naar de server wijzen; zet het bij Cloudflare op *DNS only* (grijze wolk), want de proxy laat RTMP, SRT en WebRTC niet door. Leeg laten = het IP-adres gebruiken.
3. **HTTPS**: Let's Encrypt (poort 80 moet bereikbaar zijn) of een zelfondertekend certificaat. Zonder domein altijd zelfondertekend; de browser waarschuwt één keer.
4. **Beheerder**: e-mailadres (de gebruikersnaam) en weergavenaam.
5. **Kanaal**: productie (`main`) of test (`test`). Later wisselen kan in de console.
6. **Poorten**: de standaard mediapoorten (RTMP 1935/tcp, SRT 8890/udp, WebRTC 8189/udp+tcp) of eigen poorten. De console gebruikt altijd 80 en 443.
7. **Firewall**: bij een actieve ufw of firewalld worden de poorten toegevoegd; anders kun je de Restream-firewall aanzetten (nftables, alleen SSH, web en de mediapoorten open).
8. Een **overzicht** om te bevestigen.

Daarna installeert hij PostgreSQL, nginx, Node.js 26, FFmpeg en MediaMTX als gewone services, bouwt Restream en toont:

```
Restream is geïnstalleerd

  Openen:          https://restream.voorbeeld.nl
  Gebruikersnaam:  jij@voorbeeld.nl
  Wachtwoord:      Kx7…
```

Dezelfde drie regels staan in `/root/restream-credentials.txt` (alleen root) en worden bij elke root-login getoond tot je dat bestand verwijdert.

### Zonder vragen

Elk antwoord is ook een optie; `-y` vraagt niets en gebruikt voor de rest de standaardwaarden:

```bash
curl -fsSL https://raw.githubusercontent.com/rhisijmuiden/restream/main/deploy/install.sh | bash -s -- -y \
  --domain restream.voorbeeld.nl --email jij@voorbeeld.nl --channel production --firewall --lang nl
```

| Optie | Betekenis |
| --- | --- |
| `--domain <naam>` | Openbare hostnaam (leeg: het IP-adres) |
| `--email <adres>`, `--admin-name <naam>` | Eerste beheerder |
| `--tls auto\|letsencrypt\|self-signed` | Certificaat (auto: Let's Encrypt bij een domein) |
| `--channel production\|test` | Releasekanaal |
| `--rtmp-port`, `--srt-port`, `--webrtc-port` | Openbare mediapoorten |
| `--firewall` | Restream-firewall aanzetten (vervangt een actieve ufw of firewalld) |
| `--lang en\|nl` | Taal van de installer |
| `--skip-checks` | Installeren onder de aanbeveling of op een ander OS |

### Later wijzigen

`restream-setup` start de wizard opnieuw: domein wijzigen, van zelfondertekend naar Let's Encrypt, andere poorten of een ander kanaal. Database, geheimen en gebruikers blijven bewaard.

## 2. Proxmox VE: LXC-container

Per kanaal staat er een kant-en-klare CT-template klaar, bij elke release opnieuw gebouwd:

| Kanaal | URL voor "Download from URL" |
| --- | --- |
| Productie | `https://github.com/rhisijmuiden/restream/releases/download/lxc-production/restream-production-debian-13-amd64.tar.zst` |
| Test | `https://github.com/rhisijmuiden/restream/releases/download/lxc-test/restream-test-debian-13-amd64.tar.zst` |

De checksum staat ernaast (`….tar.zst.sha256`). De template bevat Debian 13 met alles geïnstalleerd en gebouwd, maar zonder geheimen: het databasewachtwoord, de app-sleutel, de beheerder en het certificaat worden bij de eerste start van elke container gemaakt.

### a. Via de Proxmox-GUI

1. Datacenter › je node › opslag `local` › **CT Templates** › **Download from URL**. Plak de URL, klik **Query URL** en dan **Download**.
2. **Create CT**: laat **Unprivileged container** en **Nesting** aan (systemd in Debian 13 heeft nesting nodig), stel een root-wachtwoord in, kies de template, 80 GB schijf, 4 cores, 8192 MB geheugen en een netwerk (DHCP of vast).
3. Start de container. Bij de eerste start richt hij zichzelf in (ongeveer twee minuten; log: `/var/log/restream-firstboot.log`).
4. Open de **Console** en log in als root. Je ziet:

```
Restream
  Openen:          https://192.168.1.50
  Gebruikersnaam:  admin@restream.local
  Wachtwoord:      Kx7…
```

Zonder hulpscript is de beheerder `admin@restream.local` en is het adres het IP-adres van de container. Draai `restream-setup` in de container voor een domein, Let's Encrypt, andere poorten of een ander e-mailadres voor de beheerder.

### b. Met het hulpscript

Op de Proxmox-host, als root:

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/rhisijmuiden/restream/main/deploy/proxmox/restream-ct.sh)"
```

Het vraagt naar taal, kanaal, container-ID, hostnaam, cores, geheugen, schijf, opslag, bridge, DHCP of een vast adres, VLAN, een optioneel domein, het e-mailadres van de beheerder en het root-wachtwoord van de container. Het downloadt de template naar CT Templates (of hergebruikt hem als de checksum klopt), maakt een unprivileged container met nesting die met de host meestart, wacht op de eerste start en toont het adres, de gebruikersnaam en het wachtwoord.

### De container van buitenaf bereiken

Om vanaf internet te streamen stuur je door naar de container: TCP 80 en 443 (console, Let's Encrypt), TCP 1935 (RTMP), UDP 8890 (SRT) en UDP+TCP 8189 (WebRTC), of de poorten die je koos.

## 3. Appliance-ISO: een VM of een fysieke server

Een Debian 13-installer met Restream al geïnstalleerd. Downloaden:

```
https://github.com/rhisijmuiden/restream/releases/download/iso-production/restream-production-debian-13-amd64.iso
https://github.com/rhisijmuiden/restream/releases/download/iso-test/restream-test-debian-13-amd64.iso
```

Controleer hem met de `.sha256` ernaast. Daarna:

- **VM**: koppel de ISO als cd en geef de VM een schijf van 80 GB (minstens 16 GB), 4 vCPU en 8 GB RAM. In Proxmox: upload de ISO naar *ISO Images* (of *Download from URL*), maak een VM met die ISO, OS-type Linux, SCSI- of VirtIO-schijf, VirtIO-netwerk; vink *QEMU Agent* aan, de ISO installeert `qemu-guest-agent`.
- **Fysieke server**: zet de ISO op een USB-stick (`dd if=restream-…iso of=/dev/sdX bs=4M status=progress`, Rufus in DD-modus of balenaEtcher) en start daarvan op.

Hij start met BIOS en met UEFI. **Secure Boot moet uit** (de bootloader is nog niet ondertekend). Het menu start *Install Restream* na 8 seconden; *safe graphics* helpt bij schermen die zwart blijven.

De installer (Engels of Nederlands) vraagt naar:

1. de **schijf**: die wordt volledig gewist. De USB-stick waarvan je opstartte wordt nooit aangeboden;
2. het **netwerk**: DHCP, of een vast IP-adres met gateway en DNS;
3. de **hostnaam** en een optioneel **domein** (met een domein vraagt Restream bij de eerste start een Let's Encrypt-certificaat aan; zonder gebruikt hij het IP-adres met een zelfondertekend certificaat);
4. het **e-mailadres van de beheerder** en het **root-wachtwoord** van de machine;
5. een samenvatting die zegt welke schijf gewist wordt. Pas na *Ja* begint hij.

Kopiëren duurt een paar minuten. Haal het medium eruit en start opnieuw. Bij de eerste start richt de machine Restream in, in ongeveer twee minuten (eigen databasewachtwoord, app-sleutel, beheerder en certificaat; machines van dezelfde ISO delen niets). De console toont daarna het adres; **log in als root** om het adres, de gebruikersnaam en het wachtwoord te zien.

De machine is een gewone Restream-installatie: `restream-setup` wijzigt later domein, HTTPS, kanaal en poorten, en updates werken vanuit de console. De netwerkinstellingen staan in `/etc/systemd/network/20-restream.network` (`networkctl` toont de status). SSH staat aan, root logt alleen in met een sleutel (standaard in Debian): zet je sleutel vanaf de console in `/root/.ssh/authorized_keys`. Om vanaf internet te streamen open of forward je TCP 80, 443, 1935, UDP 8890 en UDP+TCP 8189.

### Zonder vragen (automatisering)

Met kernelopties doet hij de hele installatie zonder vragen, bijvoorbeeld via PXE of een testpipeline (druk in het bootmenu op `e` om ze toe te voegen):

```
restream.auto=1 restream.disk=/dev/sda restream.lang=nl restream.hostname=restream
restream.ip=192.0.2.10/24 restream.gw=192.0.2.1 restream.dns=192.0.2.1,1.1.1.1   (of restream.ip=dhcp, de standaard)
restream.domain=live.voorbeeld.nl restream.email=admin@voorbeeld.nl
restream.rootpw=… restream.finish=reboot|poweroff
```

`restream.disk` mag weg als de machine precies één schijf heeft. Zonder `restream.rootpw` wordt een willekeurig root-wachtwoord ingesteld en op de console getoond, en moet het bij de eerste login gewijzigd worden; `restream.rootpw` is voor iedereen op het live-systeem zichtbaar, dus gebruik het alleen in afgesloten netwerken.

## Updates en het productie-/testkanaal

Alle drie installeren Restream als git-checkout in `/opt/restream` met dezelfde updater. **Info › Updates** in de console zoekt naar updates, installeert ze en wisselt tussen productie (`main`) en test (`test`); een mislukte update wordt teruggedraaid. Vanuit de shell: `restream-update [--channel production|test]`. Een container van de testtemplate staat op het testkanaal; wisselen gaat in de console zoals op elke server.

## Systeemupdates, beveiligingsscan en firewall

De console zorgt ook voor de machine zelf. De app voert nooit zelf beheerderscommando's uit: hij zet een verzoek
klaar dat een kleine root-helper (`restream-ops.path` → `restream-ops.service`, code in `deploy/ops/`) controleert en
uitvoert.

- **Info › Updates › Systeem**: lijst met updates van Debian-pakketten (beveiligingsupdates gemarkeerd),
  *Systeempakketten bijwerken* (niet-interactieve `apt-get full-upgrade` die aangepaste configbestanden houdt;
  services waarvan bibliotheken veranderden worden met needrestart herstart), herstarten, en automatische updates
  (unattended-upgrades: alleen beveiliging of alles, eventueel met een herstarttijd). *Alles bijwerken* werkt eerst
  de systeempakketten en daarna Restream bij. In een LXC-container is de kernel van de Proxmox-host, dus
  kernelupdates vragen daar nooit om een herstart van de container.
- **Info › Updates › Beveiliging**: bekende kwetsbaarheden (CVE's) in de geïnstalleerde pakketten, via `debsecan`,
  met de kwetsbaarheden die een update oplost bovenaan. **Componenten** toont de versies van Node.js, MediaMTX,
  FFmpeg, PostgreSQL en nginx.
- **Beheer › Firewall**: de Restream-firewall (nftables, een eigen tabel `inet restream`). Kies wie SSH (met
  bescherming tegen brute force) en de console mag bereiken, of RTMP en SRT voor iedereen open staan of alleen voor
  **vertrouwde bronnen** (de adressen van je encoders), of WebRTC-kijkers kunnen verbinden, geblokkeerde adressen en
  eigen regels (toestaan/weigeren). Toepassen start een veiligheidstimer van 60 seconden: kan de console de wijziging
  niet bevestigen (je hebt jezelf buitengesloten), dan komen de vorige regels vanzelf terug. Vertrouwde bronnen
  controleert Restream ook zelf, dus ze werken ook waar nftables niet mag. Bij het aanzetten stopt een actieve ufw
  of firewalld (pas na je bevestiging definitief uit, dus een herstart binnen de 60 seconden brengt hem terug; weer
  aan als je de Restream-firewall uitzet).
- Vanuit de shell: `restream-cli firewall-enable` en `restream-cli firewall-disable` (zonder veiligheidstimer).
  Buitengesloten? Gebruik de console van Proxmox of je provider en draai `restream-cli firewall-disable`, of
  `nft delete table inet restream`.

## Zelf de template bouwen

De GitHub-workflow `LXC template` bouwt hem bij elke push naar `main` en `test` en start hem één keer in systemd-nspawn om de eerste start te controleren. Met de hand, op Debian of Ubuntu als root:

```bash
apt install debootstrap debian-archive-keyring zstd git curl
deploy/lxc/build-template.sh --channel test --out dist/
deploy/lxc/test-template.sh dist/restream-test-debian-13-amd64.tar.zst   # vereist systemd-container
```

De appliance-ISO bouwt de workflow `Appliance ISO` op dezelfde manier; die installeert hem ook zonder vragen in QEMU en start het resultaat met BIOS en UEFI:

```bash
apt install debootstrap debian-archive-keyring zstd git curl squashfs-tools xorriso mtools grub-pc-bin grub-efi-amd64-bin
deploy/iso/build-iso.sh --channel test --out dist/
deploy/iso/test-iso.sh dist/restream-test-debian-13-amd64.iso   # vereist qemu-system-x86, qemu-utils, ovmf
```
