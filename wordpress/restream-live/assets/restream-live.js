/*!
 * Restream Live: asks Restream whether the stream is on air and swaps the player in and out.
 * One request per stream per page, paused while the tab is hidden. No dependencies.
 * Events: "restream:live" and "restream:offline" bubble from every element (detail: { title, since }).
 */
(function () {
	'use strict';

	var text = window.restreamLiveText || { live: '', offline: '' };
	var groups = {};

	function Group(url, interval) {
		this.url = url;
		this.interval = interval;
		this.els = [];
		this.live = null; // null = not known yet
		this.offlineStreak = 0;
		this.failures = 0;
		this.timer = 0;
		this.busy = false;
	}

	Group.prototype.schedule = function (seconds) {
		var self = this;
		clearTimeout(this.timer);
		if (document.hidden) return;
		this.timer = setTimeout(function () { self.poll(); }, seconds * 1000);
	};

	Group.prototype.poll = function () {
		var self = this;
		if (this.busy) return;
		this.busy = true;
		fetch(this.url, { credentials: 'omit', mode: 'cors' })
			.then(function (r) {
				if (r.status === 403 || r.status === 404) return { live: false, gone: true };
				if (!r.ok) throw new Error('HTTP ' + r.status);
				return r.json();
			})
			.then(function (data) {
				self.failures = 0;
				self.apply(!!data.live, data);
				// A missing or restricted stream will not change soon: ask less often.
				self.schedule(data.gone ? Math.max(60, self.interval) : self.interval);
			})
			.catch(function () {
				// Network trouble: keep what is on screen and back off (up to 2 minutes).
				self.failures++;
				self.schedule(Math.min(120, self.interval * Math.pow(2, self.failures)));
			})
			.then(function () { self.busy = false; });
	};

	Group.prototype.apply = function (live, data) {
		if (live) {
			this.offlineStreak = 0;
		} else if (this.live === true && ++this.offlineStreak < 2) {
			// One missed answer during a short hiccup should not tear down a playing video.
			return;
		}
		if (live === this.live) return;
		var first = this.live === null;
		this.live = live;
		var detail = { title: data.title || '', since: data.since || null };
		for (var i = 0; i < this.els.length; i++) {
			if (this.els[i].hasAttribute('data-restream-when')) setWhen(this.els[i], live);
			else setPlayer(this.els[i], live, first);
			this.els[i].dispatchEvent(new CustomEvent(live ? 'restream:live' : 'restream:offline', { bubbles: true, detail: detail }));
		}
	};

	function setWhen(el, live) {
		el.hidden = (el.getAttribute('data-restream-when') === 'live') !== live;
	}

	function setPlayer(el, live, first) {
		var frame = el.querySelector('.restream-live__frame');
		var offline = el.querySelector('.restream-live__offline');
		var sr = el.querySelector('.restream-live__sr');
		el.classList.toggle('is-live', live);
		el.classList.toggle('is-offline', !live);
		if (live) {
			if (!frame.firstChild) {
				var iframe = document.createElement('iframe');
				iframe.src = el.getAttribute('data-restream-embed');
				iframe.title = el.getAttribute('data-restream-label') || 'Live';
				iframe.allow = 'autoplay; fullscreen; picture-in-picture';
				iframe.setAttribute('allowfullscreen', '');
				// The player needs scripts and its own origin (media requests); nothing else, no top navigation or pop-ups.
				iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation');
				iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
				frame.appendChild(iframe);
			}
			frame.hidden = false;
			offline.hidden = true;
			el.hidden = false;
		} else {
			frame.hidden = true;
			while (frame.firstChild) frame.removeChild(frame.firstChild);
			offline.hidden = false;
			if (el.classList.contains('restream-live--hide')) el.hidden = true;
		}
		if (sr && !first) sr.textContent = live ? text.live : text.offline;
	}

	function start() {
		var els = document.querySelectorAll('[data-restream-status]');
		for (var i = 0; i < els.length; i++) {
			var el = els[i];
			if (el.__restream) continue;
			el.__restream = true;
			var url = el.getAttribute('data-restream-status');
			var interval = Math.max(5, parseInt(el.getAttribute('data-restream-interval'), 10) || 15);
			var g = groups[url] || (groups[url] = new Group(url, interval));
			g.interval = Math.min(g.interval, interval);
			g.els.push(el);
			if (g.live !== null) {
				if (el.hasAttribute('data-restream-when')) setWhen(el, g.live);
				else setPlayer(el, g.live, true);
			}
		}
		Object.keys(groups).forEach(function (k) { if (groups[k].live === null) groups[k].poll(); });
	}

	document.addEventListener('visibilitychange', function () {
		Object.keys(groups).forEach(function (k) {
			var g = groups[k];
			if (document.hidden) clearTimeout(g.timer);
			else g.poll();
		});
	});

	// Themes that load content later can call this again.
	window.restreamLiveScan = start;
	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
	else start();
})();
