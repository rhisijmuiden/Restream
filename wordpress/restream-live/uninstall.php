<?php
/**
 * Removes the settings when the plugin is deleted.
 *
 * @package Restream_Live
 */

if ( ! defined( 'WP_UNINSTALL_PLUGIN' ) ) {
	exit;
}
delete_option( 'restream_live' );
delete_site_transient( 'restream_live_update' );
