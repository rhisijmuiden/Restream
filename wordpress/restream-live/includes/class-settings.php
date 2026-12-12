<?php
/**
 * Settings, Restream Live.
 *
 * @package Restream_Live
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Settings page and the connection test.
 */
final class Restream_Live_Settings {

	const PAGE = 'restream-live';

	/**
	 * Hooks.
	 */
	public static function init() {
		add_action( 'admin_menu', array( __CLASS__, 'menu' ) );
		add_action( 'admin_init', array( __CLASS__, 'register' ) );
		add_action( 'wp_ajax_restream_live_test', array( __CLASS__, 'ajax_test' ) );
		add_filter( 'plugin_action_links_' . plugin_basename( RESTREAM_LIVE_FILE ), array( __CLASS__, 'action_links' ) );
	}

	/**
	 * Adds Settings, Restream Live.
	 */
	public static function menu() {
		$hook = add_options_page( __( 'Restream Live', 'restream-live' ), __( 'Restream Live', 'restream-live' ), 'manage_options', self::PAGE, array( __CLASS__, 'page' ) );
		add_action( 'admin_print_scripts-' . $hook, array( __CLASS__, 'assets' ) );
	}

	/**
	 * "Settings" link on the Plugins screen.
	 *
	 * @param string[] $links Links.
	 * @return string[]
	 */
	public static function action_links( $links ) {
		array_unshift( $links, '<a href="' . esc_url( admin_url( 'options-general.php?page=' . self::PAGE ) ) . '">' . esc_html__( 'Settings', 'restream-live' ) . '</a>' );
		return $links;
	}

	/**
	 * Registers the option.
	 */
	public static function register() {
		register_setting(
			self::PAGE,
			Restream_Live_Options::OPTION,
			array(
				'type'              => 'array',
				'sanitize_callback' => array( 'Restream_Live_Options', 'sanitize' ),
				'default'           => Restream_Live_Options::defaults(),
			)
		);
	}

	/**
	 * Media picker and the test button.
	 */
	public static function assets() {
		wp_enqueue_media();
		$js = <<<'JS'
(function () {
	var pick = document.getElementById('restream-live-pick');
	if (pick) pick.addEventListener('click', function (e) {
		e.preventDefault();
		var frame = wp.media({ library: { type: 'image' }, multiple: false });
		frame.on('select', function () {
			document.getElementById('restream-live-image').value = frame.state().get('selection').first().toJSON().url;
		});
		frame.open();
	});
	var test = document.getElementById('restream-live-test');
	if (test) test.addEventListener('click', function (e) {
		e.preventDefault();
		var out = document.getElementById('restream-live-test-result');
		out.textContent = test.getAttribute('data-busy');
		out.className = '';
		var body = new FormData();
		body.append('action', 'restream_live_test');
		body.append('_ajax_nonce', test.getAttribute('data-nonce'));
		fetch(ajaxurl, { method: 'POST', body: body, credentials: 'same-origin' })
			.then(function (r) { return r.json(); })
			.then(function (r) {
				out.textContent = r.data && r.data.message ? r.data.message : '?';
				out.className = r.success ? 'restream-live-ok' : 'restream-live-fail';
			})
			.catch(function () { out.textContent = '?'; out.className = 'restream-live-fail'; });
	});
})();
JS;
		wp_add_inline_script( 'media-editor', $js );
	}

	/**
	 * Checks the saved address and stream from the server, so the result does not depend on the browser.
	 */
	public static function ajax_test() {
		check_ajax_referer( 'restream_live_test' );
		if ( ! current_user_can( 'manage_options' ) ) {
			wp_send_json_error( array( 'message' => __( 'You are not allowed to do this.', 'restream-live' ) ), 403 );
		}
		$stream = Restream_Live_Render::resolve( '' );
		if ( ! $stream ) {
			wp_send_json_error( array( 'message' => __( 'Fill in the Restream address and a stream first, then save.', 'restream-live' ) ) );
		}
		$args = '' !== $stream['token'] ? array( 'token' => $stream['token'] ) : array();
		$res  = wp_remote_get(
			add_query_arg( $args, $stream['url'] . '/embed/' . $stream['id'] . '/status' ),
			array(
				'timeout'     => 8,
				'redirection' => 0,
			)
		);
		if ( is_wp_error( $res ) ) {
			/* translators: %s: error message */
			wp_send_json_error( array( 'message' => sprintf( __( 'Could not reach Restream: %s', 'restream-live' ), $res->get_error_message() ) ) );
		}
		$code = (int) wp_remote_retrieve_response_code( $res );
		if ( 404 === $code ) {
			wp_send_json_error( array( 'message' => __( 'Restream answers, but does not know this stream, or its hotlink and embed are switched off.', 'restream-live' ) ) );
		}
		if ( 403 === $code ) {
			wp_send_json_error( array( 'message' => __( 'This stream only plays with a signed link. Create one in Restream (Streams, Embed, Create link) and paste it as the stream.', 'restream-live' ) ) );
		}
		$data = json_decode( (string) wp_remote_retrieve_body( $res ), true );
		if ( 200 !== $code || ! is_array( $data ) || ! array_key_exists( 'live', $data ) ) {
			/* translators: %d: HTTP status code */
			wp_send_json_error( array( 'message' => sprintf( __( 'Unexpected answer from Restream (HTTP %d). Is the address right?', 'restream-live' ), $code ) ) );
		}
		$title = isset( $data['title'] ) ? sanitize_text_field( (string) $data['title'] ) : '';
		wp_send_json_success(
			array(
				'message' => $data['live']
					/* translators: %s: stream name */
					? sprintf( __( 'Connected. "%s" is live right now.', 'restream-live' ), $title )
					/* translators: %s: stream name */
					: sprintf( __( 'Connected. "%s" is not live now; the player appears by itself when it is.', 'restream-live' ), $title ),
			)
		);
	}

	/**
	 * The settings page.
	 */
	public static function page() {
		if ( ! current_user_can( 'manage_options' ) ) {
			return;
		}
		$o    = Restream_Live_Options::all();
		$name = Restream_Live_Options::OPTION;
		?>
		<div class="wrap">
			<h1><?php esc_html_e( 'Restream Live', 'restream-live' ); ?></h1>
			<p style="max-width:52em"><?php esc_html_e( 'Shows your live stream on this site the moment you go live, and takes it away again when the stream ends. Visitors do not need to reload the page.', 'restream-live' ); ?></p>
			<style>
				.restream-live-ok { color: #00754a; font-weight: 600; }
				.restream-live-fail { color: #b32d2e; font-weight: 600; }
				.restream-live-help code { user-select: all; }
			</style>
			<form method="post" action="options.php">
				<?php settings_fields( self::PAGE ); ?>
				<table class="form-table" role="presentation">
					<tr>
						<th scope="row"><label for="restream-live-url"><?php esc_html_e( 'Restream address', 'restream-live' ); ?></label></th>
						<td>
							<input type="url" class="regular-text code" id="restream-live-url" name="<?php echo esc_attr( $name ); ?>[url]" value="<?php echo esc_attr( $o['url'] ); ?>" placeholder="https://restream.example.com">
							<p class="description"><?php esc_html_e( 'Filled in already when you downloaded the plugin from your Restream.', 'restream-live' ); ?></p>
							<?php if ( '' !== $o['url'] && ! Restream_Live_Updater::secure( $o['url'] ) ) : ?>
								<p class="description" style="color:#b32d2e"><?php esc_html_e( 'This address does not use HTTPS: the plugin works, but cannot update itself. Give Restream a domain with HTTPS to get updates.', 'restream-live' ); ?></p>
							<?php endif; ?>
						</td>
					</tr>
					<tr>
						<th scope="row"><label for="restream-live-stream"><?php esc_html_e( 'Stream', 'restream-live' ); ?></label></th>
						<td>
							<input type="text" class="large-text code" id="restream-live-stream" name="<?php echo esc_attr( $name ); ?>[stream]" value="<?php echo esc_attr( $o['stream'] ); ?>" placeholder="https://restream.example.com/embed/abc123def456">
							<p class="description"><?php esc_html_e( 'Paste the embed link from Restream (Streams, Embed), or the playback ID. For a stream that only plays with a signed link, paste that link.', 'restream-live' ); ?></p>
						</td>
					</tr>
					<tr>
						<th scope="row"><?php esc_html_e( 'When not live', 'restream-live' ); ?></th>
						<td>
							<fieldset>
								<?php
								$choices = array(
									'message' => __( 'Show a message', 'restream-live' ),
									'image'   => __( 'Show an image', 'restream-live' ),
									'hide'    => __( 'Show nothing', 'restream-live' ),
								);
								foreach ( $choices as $value => $label ) {
									printf(
										'<label style="display:block;margin-bottom:.4em"><input type="radio" name="%1$s[offline]" value="%2$s"%3$s> %4$s</label>',
										esc_attr( $name ),
										esc_attr( $value ),
										checked( $o['offline'], $value, false ),
										esc_html( $label )
									);
								}
								?>
							</fieldset>
						</td>
					</tr>
					<tr>
						<th scope="row"><label for="restream-live-message"><?php esc_html_e( 'Message', 'restream-live' ); ?></label></th>
						<td>
							<textarea class="large-text" rows="3" id="restream-live-message" name="<?php echo esc_attr( $name ); ?>[offline_message]" placeholder="<?php echo esc_attr( Restream_Live_Render::default_message() ); ?>"><?php echo esc_textarea( $o['offline_message'] ); ?></textarea>
							<p class="description"><?php esc_html_e( 'Leave empty for the standard text. Also used as the description of the image.', 'restream-live' ); ?></p>
						</td>
					</tr>
					<tr>
						<th scope="row"><label for="restream-live-image"><?php esc_html_e( 'Image', 'restream-live' ); ?></label></th>
						<td>
							<input type="url" class="regular-text code" id="restream-live-image" name="<?php echo esc_attr( $name ); ?>[offline_image]" value="<?php echo esc_attr( $o['offline_image'] ); ?>">
							<button type="button" class="button" id="restream-live-pick"><?php esc_html_e( 'Choose image', 'restream-live' ); ?></button>
						</td>
					</tr>
					<tr>
						<th scope="row"><?php esc_html_e( 'Player', 'restream-live' ); ?></th>
						<td>
							<fieldset>
								<label style="display:block;margin-bottom:.4em"><input type="checkbox" name="<?php echo esc_attr( $name ); ?>[autoplay]" value="1"<?php checked( $o['autoplay'] ); ?>> <?php esc_html_e( 'Start playing by itself (muted, visitors can turn the sound on)', 'restream-live' ); ?></label>
								<label style="display:block;margin-bottom:.4em"><input type="checkbox" name="<?php echo esc_attr( $name ); ?>[show_title]" value="1"<?php checked( $o['show_title'] ); ?>> <?php esc_html_e( 'Show the stream name in the player', 'restream-live' ); ?></label>
								<label style="display:block"><input type="checkbox" name="<?php echo esc_attr( $name ); ?>[low_latency]" value="1"<?php checked( $o['low_latency'] ); ?>> <?php esc_html_e( 'Low latency (WebRTC, about one second behind)', 'restream-live' ); ?></label>
							</fieldset>
						</td>
					</tr>
					<tr>
						<th scope="row"><label for="restream-live-interval"><?php esc_html_e( 'Check every', 'restream-live' ); ?></label></th>
						<td>
							<input type="number" min="5" max="300" step="1" class="small-text" id="restream-live-interval" name="<?php echo esc_attr( $name ); ?>[interval]" value="<?php echo esc_attr( (string) $o['interval'] ); ?>"> <?php esc_html_e( 'seconds', 'restream-live' ); ?>
							<p class="description"><?php esc_html_e( 'How quickly the player appears after you go live. Pages that are not visible do not check.', 'restream-live' ); ?></p>
						</td>
					</tr>
				</table>
				<?php submit_button(); ?>
			</form>

			<h2><?php esc_html_e( 'Test the connection', 'restream-live' ); ?></h2>
			<p>
				<button type="button" class="button button-secondary" id="restream-live-test" data-nonce="<?php echo esc_attr( wp_create_nonce( 'restream_live_test' ) ); ?>" data-busy="<?php esc_attr_e( 'Checking…', 'restream-live' ); ?>"><?php esc_html_e( 'Test now', 'restream-live' ); ?></button>
				<span id="restream-live-test-result" role="status" style="margin-left:.75em"></span>
			</p>

			<h2><?php esc_html_e( 'Putting the stream on a page', 'restream-live' ); ?></h2>
			<div class="restream-live-help" style="max-width:52em">
				<p><?php esc_html_e( 'In the block editor, add the "Restream Live" block. Anywhere else, use a shortcode:', 'restream-live' ); ?></p>
				<p><code>[restream_live]</code> <?php esc_html_e( 'the stream from these settings', 'restream-live' ); ?></p>
				<p><code>[restream_live stream="https://…/embed/…" offline="hide"]</code> <?php esc_html_e( 'another stream, and nothing when it is not live', 'restream-live' ); ?></p>
				<p><code>[restream_live_only]<?php esc_html_e( 'We are live!', 'restream-live' ); ?>[/restream_live_only]</code> <?php esc_html_e( 'content that is only visible while you are live, for example a banner on the home page', 'restream-live' ); ?></p>
				<p><code>[restream_offline_only]…[/restream_offline_only]</code> <?php esc_html_e( 'content that is only visible while you are not live', 'restream-live' ); ?></p>
				<p><?php esc_html_e( 'Other options for [restream_live]: message="…", image="…", autoplay="0", lowlatency="1", title="0", interval="10".', 'restream-live' ); ?></p>
			</div>
		</div>
		<?php
	}
}
