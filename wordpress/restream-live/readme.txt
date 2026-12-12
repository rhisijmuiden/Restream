=== Restream Live ===
Tags: live, stream, video, embed, restream
Requires at least: 6.5
Tested up to: 6.9
Requires PHP: 7.4
Stable tag: 1.0.0
License: GPL-3.0-only
License URI: https://www.gnu.org/licenses/gpl-3.0.html

Shows your Restream live stream on your site the moment you go live, and hides it again when the stream ends.

== Description ==

Download this plugin from your own Restream (menu WordPress) and the address of your Restream is filled in already.

* Block "Restream Live" and shortcode [restream_live].
* The player appears by itself when your encoder starts sending to Restream, and disappears when it stops. Visitors do not need to reload, and it works with page caching.
* When you are not live: a message, an image, or nothing.
* [restream_live_only]…[/restream_live_only] and [restream_offline_only]…[/restream_offline_only] show content only while you are, or are not, live.
* Works with streams limited to your domains and with signed links.
* Updates come from your Restream through the normal WordPress update screen, checked against a SHA-256 checksum.
* English and Dutch.

Events for theme developers: restream:live and restream:offline bubble from each player (detail: title, since).

== Changelog ==

= 1.0.0 =
* First version.
