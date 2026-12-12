<?php
/**
 * Plugin Name:       Restream Live
 * Plugin URI:        https://github.com/rhisijmuiden/restream
 * Description:       Shows your Restream live stream on your site the moment you go live, and hides it again when the stream ends. Shortcode [restream_live] and a "Restream Live" block.
 * Version:           1.0.0
 * Requires at least: 6.5
 * Requires PHP:      7.4
 * Author:            Restream
 * License:           GPL-3.0-only
 * License URI:       https://www.gnu.org/licenses/gpl-3.0.html
 * Text Domain:       restream-live
 * Domain Path:       /languages
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

define( 'RESTREAM_LIVE_VERSION', '1.0.0' );
define( 'RESTREAM_LIVE_FILE', __FILE__ );
define( 'RESTREAM_LIVE_DIR', plugin_dir_path( __FILE__ ) );
define( 'RESTREAM_LIVE_URL', plugin_dir_url( __FILE__ ) );

require_once RESTREAM_LIVE_DIR . 'includes/class-options.php';
require_once RESTREAM_LIVE_DIR . 'includes/class-render.php';
require_once RESTREAM_LIVE_DIR . 'includes/class-settings.php';
require_once RESTREAM_LIVE_DIR . 'includes/class-updater.php';

add_action(
	'init',
	static function () {
		load_plugin_textdomain( 'restream-live', false, dirname( plugin_basename( RESTREAM_LIVE_FILE ) ) . '/languages' );
		Restream_Live_Render::init();
	}
);

if ( is_admin() ) {
	Restream_Live_Settings::init();
}
Restream_Live_Updater::init();

register_activation_hook( RESTREAM_LIVE_FILE, array( 'Restream_Live_Options', 'install' ) );
