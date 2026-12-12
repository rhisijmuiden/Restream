<?php
/**
 * Shortcodes and the block. The page itself never decides whether the stream is live, because page caches
 * would freeze that answer: a small script asks Restream and swaps the player in and out.
 *
 * @package Restream_Live
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Front end output.
 */
final class Restream_Live_Render {

	/**
	 * Registers shortcodes, the block and the assets.
	 */
	public static function init() {
		add_shortcode( 'restream_live', array( __CLASS__, 'shortcode' ) );
		add_shortcode( 'restream_live_only', array( __CLASS__, 'shortcode_live_only' ) );
		add_shortcode( 'restream_offline_only', array( __CLASS__, 'shortcode_offline_only' ) );

		wp_register_script( 'restream-live', RESTREAM_LIVE_URL . 'assets/restream-live.js', array(), RESTREAM_LIVE_VERSION, array( 'strategy' => 'defer', 'in_footer' => true ) );
		wp_register_style( 'restream-live', RESTREAM_LIVE_URL . 'assets/restream-live.css', array(), RESTREAM_LIVE_VERSION );
		// Screen reader announcements, translated here so the script needs no translation files of its own.
		$text = array(
			'live'    => __( 'The live stream has started.', 'restream-live' ),
			'offline' => __( 'The live stream has ended.', 'restream-live' ),
		);
		wp_add_inline_script( 'restream-live', 'window.restreamLiveText=' . wp_json_encode( $text ) . ';', 'before' );

		register_block_type(
			RESTREAM_LIVE_DIR . 'blocks/live',
			array( 'render_callback' => array( __CLASS__, 'render_block' ) )
		);
		add_action( 'enqueue_block_editor_assets', array( __CLASS__, 'editor_strings' ) );
	}

	/**
	 * Resolves the stream to show: the shortcode/block value, otherwise the default from the settings.
	 *
	 * @param string $stream Embed link, playback id, or ''.
	 * @param string $url    Must be the Restream from the settings when given.
	 * @return array{id: string, token: string, url: string}|null
	 */
	public static function resolve( $stream, $url = '' ) {
		$parsed = Restream_Live_Options::parse_stream( '' !== trim( (string) $stream ) ? $stream : (string) Restream_Live_Options::get( 'stream' ) );
		$base   = (string) Restream_Live_Options::get( 'url' );
		if ( ! $parsed || '' === $base ) {
			return null;
		}
		// Only the Restream from the settings: authors without the right to add iframes must not be able to
		// point the player (or the status checks) at another site. A url= attribute must name that same Restream.
		$other = Restream_Live_Options::clean_url( (string) $url );
		if ( ( '' !== $parsed['url'] && $parsed['url'] !== $base ) || ( '' !== $other && $other !== $base ) ) {
			return null;
		}
		$parsed['url'] = $base;
		return $parsed;
	}

	/**
	 * True/false from a shortcode attribute ("1", "yes", "true", "on").
	 *
	 * @param mixed $value   Attribute value.
	 * @param bool  $default When empty.
	 * @return bool
	 */
	private static function flag( $value, $default ) {
		if ( null === $value || '' === $value ) {
			return (bool) $default;
		}
		if ( is_bool( $value ) ) {
			return $value;
		}
		return in_array( strtolower( (string) $value ), array( '1', 'yes', 'true', 'on' ), true );
	}

	/**
	 * Default text when the stream is off air.
	 *
	 * @return string
	 */
	public static function default_message() {
		return __( 'We are not live right now. The stream appears here by itself as soon as we go live.', 'restream-live' );
	}

	/**
	 * [restream_live stream="…" offline="message|image|hide" message="…" image="…" autoplay="1" lowlatency="0" title="1" url="…"]
	 *
	 * @param array|string $atts Attributes.
	 * @return string
	 */
	public static function shortcode( $atts ) {
		$atts = shortcode_atts(
			array(
				'stream'     => '',
				'url'        => '',
				'offline'    => '',
				'message'    => '',
				'image'      => '',
				'autoplay'   => '',
				'lowlatency' => '',
				'title'      => '',
				'interval'   => '',
				'class'      => '',
			),
			is_array( $atts ) ? $atts : array(),
			'restream_live'
		);
		return self::player( $atts );
	}

	/**
	 * Block render callback; the block uses the same attributes as the shortcode.
	 *
	 * @param array $attributes Block attributes.
	 * @return string
	 */
	public static function render_block( $attributes ) {
		$a = is_array( $attributes ) ? $attributes : array();
		return self::player(
			array(
				'stream'     => isset( $a['stream'] ) ? (string) $a['stream'] : '',
				'url'        => '',
				'offline'    => isset( $a['offline'] ) ? (string) $a['offline'] : '',
				'message'    => isset( $a['message'] ) ? (string) $a['message'] : '',
				'image'      => isset( $a['image'] ) ? (string) $a['image'] : '',
				'autoplay'   => isset( $a['autoplay'] ) && '' !== $a['autoplay'] ? $a['autoplay'] : '',
				'lowlatency' => '',
				'title'      => '',
				'interval'   => '',
				'class'      => isset( $a['className'] ) ? (string) $a['className'] : '',
			)
		);
	}

	/**
	 * The player container. Starts in the offline state; the script turns it into a player when live.
	 *
	 * @param array<string, string> $atts Normalised attributes.
	 * @return string
	 */
	public static function player( array $atts ) {
		$stream = self::resolve( $atts['stream'], $atts['url'] );
		if ( ! $stream ) {
			if ( current_user_can( 'manage_options' ) ) {
				return '<p class="restream-live-notice">' . esc_html__( 'Restream Live: no stream set. Choose one under Settings, Restream Live, or add stream="…" with the embed link.', 'restream-live' ) . '</p>';
			}
			return '';
		}
		$o = Restream_Live_Options::all();

		$offline = in_array( $atts['offline'], array( 'message', 'image', 'hide' ), true ) ? $atts['offline'] : (string) $o['offline'];
		$message = '' !== $atts['message'] ? $atts['message'] : (string) $o['offline_message'];
		if ( '' === trim( wp_strip_all_tags( $message ) ) ) {
			$message = self::default_message();
		}
		$image    = '' !== $atts['image'] ? $atts['image'] : (string) $o['offline_image'];
		$autoplay = self::flag( $atts['autoplay'], $o['autoplay'] );
		$low      = self::flag( $atts['lowlatency'], $o['low_latency'] );
		$title    = self::flag( $atts['title'], $o['show_title'] );
		$interval = '' !== $atts['interval'] ? max( 5, min( 300, (int) $atts['interval'] ) ) : (int) $o['interval'];

		$embed_args = array();
		if ( $autoplay ) {
			// Browsers only start a video by themselves when it is muted; viewers unmute in the player.
			$embed_args['autoplay'] = '1';
			$embed_args['muted']    = '1';
		}
		if ( $low ) {
			$embed_args['mode'] = 'webrtc';
		}
		if ( ! $title ) {
			$embed_args['title'] = '0';
		}
		$status_args = array();
		if ( '' !== $stream['token'] ) {
			$embed_args['token']  = $stream['token'];
			$status_args['token'] = $stream['token'];
		}
		$embed  = add_query_arg( $embed_args, $stream['url'] . '/embed/' . $stream['id'] );
		$status = add_query_arg( $status_args, $stream['url'] . '/embed/' . $stream['id'] . '/status' );

		wp_enqueue_script( 'restream-live' );
		wp_enqueue_style( 'restream-live' );

		$classes = array( 'restream-live', 'restream-live--' . $offline, 'is-offline' );
		foreach ( preg_split( '/\s+/', (string) $atts['class'] ) as $c ) {
			if ( '' !== $c ) {
				$classes[] = sanitize_html_class( $c );
			}
		}

		$offline_html = '';
		if ( 'image' === $offline && '' !== $image ) {
			$offline_html = '<img class="restream-live__image" src="' . esc_url( $image ) . '" alt="' . esc_attr( wp_strip_all_tags( $message ) ) . '" loading="lazy" decoding="async">';
		} elseif ( 'hide' !== $offline ) {
			$offline_html = '<div class="restream-live__message"><span class="restream-live__dot" aria-hidden="true"></span><div class="restream-live__text">' . wp_kses_post( wpautop( $message ) ) . '</div></div>';
		}

		return sprintf(
			'<div class="%1$s" data-restream-status="%2$s" data-restream-embed="%3$s" data-restream-interval="%4$d" data-restream-label="%5$s"%6$s>' .
			'<div class="restream-live__frame" hidden></div>' .
			'<div class="restream-live__offline">%7$s</div>' .
			'<p class="restream-live__sr" aria-live="polite"></p>' .
			'</div>',
			esc_attr( implode( ' ', $classes ) ),
			esc_url( $status ),
			esc_url( $embed ),
			$interval,
			esc_attr__( 'Live stream', 'restream-live' ),
			'hide' === $offline ? ' hidden' : '',
			$offline_html
		);
	}

	/**
	 * [restream_live_only]…[/restream_live_only]: content that is only visible while the stream is live.
	 *
	 * @param array|string $atts    Attributes (stream, url).
	 * @param string|null  $content Content.
	 * @return string
	 */
	public static function shortcode_live_only( $atts, $content = null ) {
		return self::conditional( $atts, $content, 'live' );
	}

	/**
	 * [restream_offline_only]…[/restream_offline_only]: content that is only visible while the stream is off air.
	 *
	 * @param array|string $atts    Attributes (stream, url).
	 * @param string|null  $content Content.
	 * @return string
	 */
	public static function shortcode_offline_only( $atts, $content = null ) {
		return self::conditional( $atts, $content, 'offline' );
	}

	/**
	 * Wrapper the script shows or hides.
	 *
	 * @param array|string $atts    Attributes.
	 * @param string|null  $content Content.
	 * @param string       $when    live or offline.
	 * @return string
	 */
	private static function conditional( $atts, $content, $when ) {
		$atts   = shortcode_atts(
			array(
				'stream' => '',
				'url'    => '',
			),
			is_array( $atts ) ? $atts : array()
		);
		$stream = self::resolve( $atts['stream'], $atts['url'] );
		if ( ! $stream ) {
			return '';
		}
		wp_enqueue_script( 'restream-live' );
		wp_enqueue_style( 'restream-live' );
		$args   = '' !== $stream['token'] ? array( 'token' => $stream['token'] ) : array();
		$status = add_query_arg( $args, $stream['url'] . '/embed/' . $stream['id'] . '/status' );
		return sprintf(
			'<div class="restream-live-when" data-restream-status="%1$s" data-restream-when="%2$s" data-restream-interval="%3$d"%4$s>%5$s</div>',
			esc_url( $status ),
			esc_attr( $when ),
			(int) Restream_Live_Options::get( 'interval' ),
			'live' === $when ? ' hidden' : '',
			do_shortcode( (string) $content )
		);
	}

	/**
	 * Labels for the block editor, translated on the server (no JSON translation files needed).
	 */
	public static function editor_strings() {
		$handle = generate_block_asset_handle( 'restream/live', 'editorScript' );
		$text   = array(
			'title'          => __( 'Restream Live', 'restream-live' ),
			'description'    => __( 'Shows the live stream as soon as you go live in Restream, and hides it again when you stop.', 'restream-live' ),
			'stream'         => __( 'Stream', 'restream-live' ),
			'streamHelp'     => __( 'Paste the embed link from Restream (Streams, Embed). Leave empty for the stream from the plugin settings.', 'restream-live' ),
			'offline'        => __( 'When not live', 'restream-live' ),
			'useDefault'     => __( 'As in the settings', 'restream-live' ),
			'showMessage'    => __( 'Show a message', 'restream-live' ),
			'showImage'      => __( 'Show an image', 'restream-live' ),
			'hide'           => __( 'Show nothing', 'restream-live' ),
			'message'        => __( 'Message', 'restream-live' ),
			'image'          => __( 'Image address', 'restream-live' ),
			'autoplay'       => __( 'Start playing by itself (muted)', 'restream-live' ),
			'on'             => __( 'On', 'restream-live' ),
			'off'            => __( 'Off', 'restream-live' ),
			'placeholder'    => __( 'The live stream appears here on your site while you are live.', 'restream-live' ),
			'defaultStream'  => __( 'Stream from the plugin settings', 'restream-live' ),
			'noStream'       => __( 'No stream set yet. Paste an embed link in the block settings or under Settings, Restream Live.', 'restream-live' ),
			'hasDefault'     => '' !== (string) Restream_Live_Options::get( 'stream' ),
			'defaultMessage' => self::default_message(),
		);
		wp_add_inline_script( $handle, 'window.restreamLiveEditor=' . wp_json_encode( $text ) . ';', 'before' );
	}
}
