<?php
/**
 * Settings storage and the parsing of a stream link.
 *
 * @package Restream_Live
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Reads and normalises the plugin settings (one option, restream_live).
 */
final class Restream_Live_Options {

	const OPTION = 'restream_live';

	/**
	 * Default settings. The Restream address comes from restream-defaults.json, which Restream puts in the
	 * download, so the plugin works right after activating.
	 *
	 * @return array<string, mixed>
	 */
	public static function defaults() {
		return array(
			'url'             => self::bundled_url(),
			'stream'          => '',
			'offline'         => 'message',
			'offline_message' => '',
			'offline_image'   => '',
			'autoplay'        => true,
			'low_latency'     => false,
			'show_title'      => true,
			'interval'        => 15,
		);
	}

	/**
	 * Address from restream-defaults.json, or ''.
	 *
	 * @return string
	 */
	public static function bundled_url() {
		$file = RESTREAM_LIVE_DIR . 'restream-defaults.json';
		if ( ! is_readable( $file ) ) {
			return '';
		}
		$data = json_decode( (string) file_get_contents( $file ), true ); // phpcs:ignore WordPress.WP.AlternativeFunctions.file_get_contents_file_get_contents
		return is_array( $data ) && isset( $data['url'] ) ? self::clean_url( (string) $data['url'] ) : '';
	}

	/**
	 * All settings, merged with the defaults.
	 *
	 * @return array<string, mixed>
	 */
	public static function all() {
		$saved = get_option( self::OPTION, array() );
		$all   = array_merge( self::defaults(), is_array( $saved ) ? $saved : array() );
		if ( '' === $all['url'] ) {
			$all['url'] = self::bundled_url();
		}
		return $all;
	}

	/**
	 * One setting.
	 *
	 * @param string $key Setting name.
	 * @return mixed
	 */
	public static function get( $key ) {
		$all = self::all();
		return isset( $all[ $key ] ) ? $all[ $key ] : null;
	}

	/**
	 * Creates the option on activation without overwriting earlier settings.
	 */
	public static function install() {
		if ( false === get_option( self::OPTION ) ) {
			add_option( self::OPTION, self::defaults() );
		}
	}

	/**
	 * An http(s) address without a trailing slash, or '' when it is not one.
	 *
	 * @param string $url Address.
	 * @return string
	 */
	public static function clean_url( $url ) {
		$url = trim( $url );
		if ( ! preg_match( '#^https?://#i', $url ) ) {
			return '';
		}
		$url = esc_url_raw( $url, array( 'http', 'https' ) );
		$url = preg_replace( '#[?\#].*$#', '', $url );
		// Same address, same spelling: lower-case scheme and host, no default port.
		$url = preg_replace_callback(
			'#^(https?)://([^/:]+)(:\d+)?#i',
			static function ( $m ) {
				$scheme = strtolower( $m[1] );
				$port   = isset( $m[3] ) ? $m[3] : '';
				if ( ( 'https' === $scheme && ':443' === $port ) || ( 'http' === $scheme && ':80' === $port ) ) {
					$port = '';
				}
				return $scheme . '://' . strtolower( $m[2] ) . $port;
			},
			(string) $url
		);
		return untrailingslashit( (string) $url );
	}

	/**
	 * Accepts what people paste: an embed link (https://…/embed/<id>?token=…), a hotlink
	 * (https://…/live/<id>/…), or just the playback id. Returns the playback id, the token and,
	 * when the link names one, the Restream address.
	 *
	 * @param string $input Pasted value.
	 * @return array{id: string, token: string, url: string}|null
	 */
	public static function parse_stream( $input ) {
		$input = trim( (string) $input );
		if ( '' === $input ) {
			return null;
		}
		if ( preg_match( '/^[a-z0-9]{6,32}$/', $input ) ) {
			return array(
				'id'    => $input,
				'token' => '',
				'url'   => '',
			);
		}
		$parts = wp_parse_url( $input );
		if ( empty( $parts['host'] ) || empty( $parts['path'] ) ) {
			return null;
		}
		if ( ! preg_match( '#^(.*?)/(?:embed|live)/([a-z0-9]{6,32})(?:~([0-9a-z]{1,8}\.[A-Za-z0-9_-]{22}))?(?:/|$)#', $parts['path'], $m ) ) {
			return null;
		}
		$token = isset( $m[3] ) ? $m[3] : '';
		if ( '' === $token && ! empty( $parts['query'] ) ) {
			parse_str( $parts['query'], $query );
			if ( isset( $query['token'] ) && is_string( $query['token'] ) && preg_match( '/^[0-9a-z]{1,8}\.[A-Za-z0-9_-]{22}$/', $query['token'] ) ) {
				$token = $query['token'];
			}
		}
		$scheme = isset( $parts['scheme'] ) ? strtolower( $parts['scheme'] ) : 'https';
		$port   = isset( $parts['port'] ) ? ':' . (int) $parts['port'] : '';
		return array(
			'id'    => $m[2],
			'token' => $token,
			'url'   => self::clean_url( $scheme . '://' . $parts['host'] . $port . $m[1] ),
		);
	}

	/**
	 * Sanitises the settings form.
	 *
	 * @param mixed $input Submitted values.
	 * @return array<string, mixed>
	 */
	public static function sanitize( $input ) {
		$input = is_array( $input ) ? wp_unslash( $input ) : array();
		$out   = self::defaults();

		$out['url']    = self::clean_url( isset( $input['url'] ) ? (string) $input['url'] : '' );
		$out['stream'] = isset( $input['stream'] ) ? sanitize_text_field( (string) $input['stream'] ) : '';
		$parsed        = self::parse_stream( $out['stream'] );
		if ( '' !== $out['stream'] && null === $parsed ) {
			add_settings_error( self::OPTION, 'stream', __( 'That is not a Restream embed link or playback ID. Copy the embed link from Restream (Streams, Embed).', 'restream-live' ) );
			$out['stream'] = '';
		}
		// A full link also tells us the address; fill it in when the field was left empty.
		if ( '' === $out['url'] && $parsed && '' !== $parsed['url'] ) {
			$out['url'] = $parsed['url'];
		}
		if ( '' === $out['url'] ) {
			$out['url'] = self::bundled_url();
		}

		$offline        = isset( $input['offline'] ) ? (string) $input['offline'] : 'message';
		$out['offline'] = in_array( $offline, array( 'message', 'image', 'hide' ), true ) ? $offline : 'message';

		$out['offline_message'] = isset( $input['offline_message'] ) ? wp_kses_post( (string) $input['offline_message'] ) : '';
		$out['offline_image']   = isset( $input['offline_image'] ) ? esc_url_raw( (string) $input['offline_image'], array( 'http', 'https' ) ) : '';
		$out['autoplay']        = ! empty( $input['autoplay'] );
		$out['low_latency']     = ! empty( $input['low_latency'] );
		$out['show_title']      = ! empty( $input['show_title'] );
		$out['interval']        = isset( $input['interval'] ) ? max( 5, min( 300, (int) $input['interval'] ) ) : 15;
		return $out;
	}
}
