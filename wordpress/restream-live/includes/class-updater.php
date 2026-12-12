<?php
/**
 * Updates from the Restream server the plugin was downloaded from, through the normal WordPress update screen.
 *
 * @package Restream_Live
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Plugin updates from <Restream>/wordpress/restream-live.json.
 */
final class Restream_Live_Updater {

	const SLUG      = 'restream-live';
	const TRANSIENT = 'restream_live_update';

	/**
	 * Hooks.
	 */
	public static function init() {
		add_filter( 'pre_set_site_transient_update_plugins', array( __CLASS__, 'check' ) );
		add_filter( 'plugins_api', array( __CLASS__, 'info' ), 10, 3 );
		add_filter( 'upgrader_pre_download', array( __CLASS__, 'verified_download' ), 10, 4 );
		add_action( 'upgrader_process_complete', array( __CLASS__, 'forget' ), 10, 0 );
	}

	/**
	 * Plugin basename (restream-live/restream-live.php).
	 *
	 * @return string
	 */
	private static function basename() {
		return plugin_basename( RESTREAM_LIVE_FILE );
	}

	/**
	 * Update information from Restream, cached for six hours (one hour after a failure).
	 *
	 * @param bool $fresh Skip the cache.
	 * @return array<string, mixed>|null
	 */
	public static function remote( $fresh = false ) {
		$base = (string) Restream_Live_Options::get( 'url' );
		// The checksum travels with the download, so it only protects against tampering over HTTPS.
		if ( ! self::secure( $base ) ) {
			return null;
		}
		$cached = get_site_transient( self::TRANSIENT );
		if ( ! $fresh && is_array( $cached ) && isset( $cached['base'] ) && $cached['base'] === $base ) {
			return $cached['data'];
		}
		$data = null;
		$res  = wp_remote_get(
			$base . '/wordpress/' . self::SLUG . '.json',
			array(
				'timeout'     => 8,
				'redirection' => 0,
			)
		);
		if ( ! is_wp_error( $res ) && 200 === (int) wp_remote_retrieve_response_code( $res ) ) {
			$json = json_decode( (string) wp_remote_retrieve_body( $res ), true );
			if ( is_array( $json ) && isset( $json['version'], $json['download_url'] ) && self::trusted( (string) $json['download_url'], $base ) ) {
				$data = $json;
			}
		}
		set_site_transient(
			self::TRANSIENT,
			array(
				'base' => $base,
				'data' => $data,
			),
			$data ? 6 * HOUR_IN_SECONDS : HOUR_IN_SECONDS
		);
		return $data;
	}

	/**
	 * Updates only come over HTTPS.
	 *
	 * @param string $base Restream address.
	 * @return bool
	 */
	public static function secure( $base ) {
		return 0 === stripos( $base, 'https://' );
	}

	/**
	 * Only downloads from the configured Restream itself are accepted.
	 *
	 * @param string $url  Download address.
	 * @param string $base Restream address.
	 * @return bool
	 */
	private static function trusted( $url, $base ) {
		return 0 === strpos( $url, $base . '/wordpress/' );
	}

	/**
	 * Adds the update to WordPress's list when Restream has a newer version.
	 *
	 * @param mixed $transient update_plugins transient.
	 * @return mixed
	 */
	public static function check( $transient ) {
		if ( ! is_object( $transient ) ) {
			return $transient;
		}
		$data = self::remote();
		if ( ! $data ) {
			return $transient;
		}
		$item = (object) array(
			'id'           => self::basename(),
			'slug'         => self::SLUG,
			'plugin'       => self::basename(),
			'new_version'  => (string) $data['version'],
			'url'          => isset( $data['homepage'] ) ? (string) $data['homepage'] : '',
			'package'      => (string) $data['download_url'],
			'requires'     => isset( $data['requires'] ) ? (string) $data['requires'] : '',
			'requires_php' => isset( $data['requires_php'] ) ? (string) $data['requires_php'] : '',
			'tested'       => isset( $data['tested'] ) ? (string) $data['tested'] : '',
		);
		if ( version_compare( (string) $data['version'], RESTREAM_LIVE_VERSION, '>' ) ) {
			$transient->response[ self::basename() ] = $item;
		} else {
			$transient->no_update[ self::basename() ] = $item;
		}
		return $transient;
	}

	/**
	 * The "View details" window.
	 *
	 * @param mixed  $result Default result.
	 * @param string $action plugins_api action.
	 * @param object $args   Arguments.
	 * @return mixed
	 */
	public static function info( $result, $action, $args ) {
		if ( 'plugin_information' !== $action || ! isset( $args->slug ) || self::SLUG !== $args->slug ) {
			return $result;
		}
		$data = self::remote();
		if ( ! $data ) {
			return $result;
		}
		return (object) array(
			'name'          => __( 'Restream Live', 'restream-live' ),
			'slug'          => self::SLUG,
			'version'       => (string) $data['version'],
			'author'        => isset( $data['author'] ) ? esc_html( (string) $data['author'] ) : '',
			'homepage'      => isset( $data['homepage'] ) ? esc_url( (string) $data['homepage'] ) : '',
			'requires'      => isset( $data['requires'] ) ? (string) $data['requires'] : '',
			'requires_php'  => isset( $data['requires_php'] ) ? (string) $data['requires_php'] : '',
			'tested'        => isset( $data['tested'] ) ? (string) $data['tested'] : '',
			'download_link' => (string) $data['download_url'],
			'sections'      => array(
				'description' => esc_html__( 'Shows your Restream live stream on your site the moment you go live, and hides it again when the stream ends.', 'restream-live' ),
			),
		);
	}

	/**
	 * Downloads our own update and checks it against the SHA-256 that Restream published, before
	 * WordPress unpacks it. Other downloads are left alone.
	 *
	 * @param mixed  $reply    False to let WordPress download.
	 * @param string $package  Download address.
	 * @param object $upgrader Upgrader.
	 * @param array  $extra    Extra data (plugin basename).
	 * @return mixed
	 */
	public static function verified_download( $reply, $package, $upgrader, $extra = array() ) {
		$data = self::remote();
		if ( false !== $reply || ! $data || (string) $data['download_url'] !== $package ) {
			return $reply;
		}
		if ( ! self::secure( $package ) ) {
			return new WP_Error( 'restream_live_insecure', __( 'Updates of Restream Live only install over HTTPS.', 'restream-live' ) );
		}
		if ( empty( $data['sha256'] ) || ! preg_match( '/^[a-f0-9]{64}$/', (string) $data['sha256'] ) ) {
			return new WP_Error( 'restream_live_no_checksum', __( 'Restream did not publish a checksum for this update.', 'restream-live' ) );
		}
		$file = download_url( $package, 120 );
		if ( is_wp_error( $file ) ) {
			return $file;
		}
		if ( ! hash_equals( (string) $data['sha256'], (string) hash_file( 'sha256', $file ) ) ) {
			wp_delete_file( $file );
			// The zip changed since the check (for example after a Restream update): look again next time.
			self::forget();
			return new WP_Error( 'restream_live_checksum', __( 'The downloaded update does not match the checksum from Restream. Try again.', 'restream-live' ) );
		}
		return $file;
	}

	/**
	 * Drops the cached update information.
	 */
	public static function forget() {
		delete_site_transient( self::TRANSIENT );
	}
}
