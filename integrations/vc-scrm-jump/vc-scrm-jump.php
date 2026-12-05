<?php
/**
 * Plugin Name:       VialCove SCRM One-Click Jump
 * Plugin URI:        https://scrm.lunhuiyan.com
 * Description:       在独立站后台订单详情、订单列表、弃单列表及弃单详情手机号旁挂载 WA Desk SCRM 一键跳转建档图标（零侵入旁路插件，买家前台零加载）。
 * Version:           1.0.0
 * Requires at least: 6.5
 * Requires PHP:      8.1
 * Author:            VialCove Platform
 * Text Domain:       vc-scrm-jump
 *
 * @package VialCoveScrmJump
 */

namespace VialCoveScrmJump;

defined( 'ABSPATH' ) || exit;

define( 'VC_SCRM_JUMP_VERSION', '1.0.0' );
define( 'VC_SCRM_JUMP_DEFAULT_ORIGIN', 'https://scrm.lunhuiyan.com' );

/**
 * Pure URL & payload helper (also unit-testable outside WordPress).
 */
final class Url_Builder {

	/** Common ISO-2 country dial codes used only when a stored phone lacks a leading '+' / '00'. */
	private const COUNTRY_DIAL = array(
		'US' => '1',
		'PR' => '1',
		'CA' => '1',
		'GU' => '1',
		'VI' => '1',
		'AS' => '1',
		'MP' => '1',
		'UM' => '1',
		'GB' => '44',
		'UK' => '44',
		'AU' => '61',
		'DE' => '49',
		'FR' => '33',
		'ES' => '34',
		'IT' => '39',
		'NL' => '31',
		'MX' => '52',
		'BR' => '55',
		'AE' => '971',
		'SA' => '966',
		'SG' => '65',
		'MY' => '60',
		'JP' => '81',
		'KR' => '82',
		'HK' => '852',
		'TW' => '886',
		'CN' => '86',
	);

	private const TRUNK_ZERO_COUNTRIES = array( 'GB', 'UK', 'AU', 'DE', 'FR', 'IT', 'NL', 'MY', 'JP', 'KR', 'TW' );

	private const NANP_COUNTRIES = array( 'US', 'PR', 'CA', 'GU', 'VI', 'AS', 'MP', 'UM' );

	public static function origin(): string {
		$origin = defined( 'VC_SCRM_ORIGIN' ) ? (string) constant( 'VC_SCRM_ORIGIN' ) : VC_SCRM_JUMP_DEFAULT_ORIGIN;
		if ( function_exists( 'apply_filters' ) ) {
			$origin = (string) apply_filters( 'vc_scrm_jump_origin', $origin );
		}
		$origin = rtrim( trim( $origin ), '/' );
		return preg_match( '#^https?://[A-Za-z0-9.\-:]+$#', $origin ) ? $origin : VC_SCRM_JUMP_DEFAULT_ORIGIN;
	}

	public static function digits_only( string $s ): string {
		return (string) preg_replace( '/\D+/', '', $s );
	}

	/**
	 * Normalize a customer phone number into E.164 when possible so WA Desk SCRM never misdetects country codes
	 * (e.g. a bare 10-digit US/PR number starting with 787 must become +1787..., not +7 Russia).
	 */
	public static function normalize_phone( string $raw, string $country = '', string $state = '' ): string {
		$raw = trim( $raw );
		if ( '' === $raw ) {
			return '';
		}
		$has_plus = str_starts_with( $raw, '+' );
		$has_00   = ! $has_plus && str_starts_with( $raw, '00' );
		$digits   = self::digits_only( $raw );
		if ( strlen( $digits ) < 7 ) {
			return '';
		}
		if ( $has_plus ) {
			return '+' . substr( $digits, 0, 20 );
		}
		if ( $has_00 && strlen( $digits ) >= 9 ) {
			return '+' . substr( $digits, 2, 20 );
		}

		$cc = strtoupper( trim( $country ) );
		$st = strtoupper( trim( $state ) );
		if ( 'PR' === $st ) {
			$cc = 'PR';
		}

		if ( '' === $cc || in_array( $cc, self::NANP_COUNTRIES, true ) ) {
			if ( 10 === strlen( $digits ) && ! str_starts_with( $digits, '0' ) && ! str_starts_with( $digits, '1' ) ) {
				return '+1' . $digits;
			}
			if ( 11 === strlen( $digits ) && str_starts_with( $digits, '1' ) ) {
				return '+' . $digits;
			}
		}

		if ( '' !== $cc && isset( self::COUNTRY_DIAL[ $cc ] ) ) {
			$dial = self::COUNTRY_DIAL[ $cc ];
			if ( str_starts_with( $digits, $dial ) && strlen( $digits ) >= strlen( $dial ) + 7 ) {
				return '+' . substr( $digits, 0, 20 );
			}
			$local = $digits;
			if ( in_array( $cc, self::TRUNK_ZERO_COUNTRIES, true ) && str_starts_with( $local, '0' ) && strlen( $local ) >= 9 ) {
				$local = ltrim( $local, '0' );
			}
			if ( '' !== $local && strlen( $local ) <= 11 ) {
				return '+' . substr( $dial . $local, 0, 20 );
			}
		}

		return strlen( $digits ) >= 10 ? '+' . substr( $digits, 0, 20 ) : substr( $digits, 0, 20 );
	}

	/**
	 * Parse query parameters from a landing URL or raw query string (safe against malformed URLs).
	 *
	 * @return array<string,string>
	 */
	public static function parse_query_params( string $url_or_query ): array {
		$url_or_query = trim( $url_or_query );
		if ( '' === $url_or_query ) {
			return array();
		}
		$query = '';
		if ( str_contains( $url_or_query, '?' ) ) {
			$parsed = wp_parse_url_safe( $url_or_query, PHP_URL_QUERY );
			$query  = is_string( $parsed ) ? $parsed : '';
		} elseif ( str_contains( $url_or_query, '=' ) && ! str_starts_with( $url_or_query, 'http' ) ) {
			$query = ltrim( $url_or_query, '?' );
		}
		if ( '' === $query ) {
			return array();
		}
		$raw = array();
		parse_str( $query, $raw );
		$out = array();
		foreach ( $raw as $k => $v ) {
			if ( is_string( $k ) && is_scalar( $v ) ) {
				$out[ strtolower( $k ) ] = trim( (string) $v );
			}
		}
		return $out;
	}

	private static function is_placeholder( string $v ): bool {
		$v = trim( $v );
		if ( '' === $v ) {
			return true;
		}
		if ( str_contains( $v, '{{' ) || str_contains( $v, '}}' ) ) {
			return true;
		}
		return in_array( strtolower( $v ), array( '(none)', '(direct)', '(not set)', 'null', 'undefined' ), true );
	}

	/**
	 * Accurately distinguish Instagram vs Facebook using placement first, then utm_source / source.
	 * Matches storefront-push-api.md resolveAdSource().
	 *
	 * @param array<string,string> $landing_params
	 */
	public static function resolve_ad_source( string $raw_source, string $placement, array $landing_params = array() ): string {
		$pl = strtolower( trim( '' !== $placement ? $placement : (string) ( $landing_params['placement'] ?? '' ) ) );
		if ( '' !== $pl && ! self::is_placeholder( $pl ) ) {
			if ( str_contains( $pl, 'instagram' ) || str_starts_with( $pl, 'ig' ) ) {
				return 'ig';
			}
			if ( str_contains( $pl, 'facebook' ) || str_starts_with( $pl, 'fb' ) ) {
				return 'fb';
			}
		}

		$src = trim( '' !== $raw_source && ! self::is_placeholder( $raw_source ) ? $raw_source : (string) ( $landing_params['utm_source'] ?? '' ) );
		if ( self::is_placeholder( $src ) ) {
			return '';
		}
		$low = strtolower( $src );
		if ( 'ig' === $low || 'instagram' === $low || str_starts_with( $low, 'ig/' ) || str_contains( $low, 'instagram' ) ) {
			return 'ig';
		}
		if ( 'fb' === $low || 'facebook' === $low || str_starts_with( $low, 'fb/' ) || str_contains( $low, 'facebook' ) ) {
			return 'fb';
		}
		return self::clip( $src, 40 );
	}

	public static function clip( string $text, int $max ): string {
		$text = trim( (string) preg_replace( '/[\r\n\t]+/', ' ', $text ) );
		if ( '' === $text ) {
			return '';
		}
		return function_exists( 'mb_substr' ) ? mb_substr( $text, 0, $max, 'UTF-8' ) : substr( $text, 0, $max );
	}

	/**
	 * Build WA Desk SCRM hash deep-link URL: https://scrm.lunhuiyan.com/#new-customer?...
	 *
	 * @param array<string,mixed> $c
	 */
	public static function build( array $c ): string {
		$country = strtoupper( trim( (string) ( $c['country'] ?? '' ) ) );
		$state   = trim( (string) ( $c['state'] ?? '' ) );
		$phone   = self::normalize_phone( (string) ( $c['phone'] ?? '' ), $country, $state );
		if ( '' === $phone ) {
			return '';
		}

		$landing_params = self::parse_query_params( (string) ( $c['landingUrl'] ?? '' ) );
		if ( ! empty( $c['extraQuery'] ) ) {
			$extra          = self::parse_query_params( (string) $c['extraQuery'] );
			$landing_params = array_merge( $extra, $landing_params );
		}

		$p = array( 'phone' => $phone );

		$first = self::clip( (string) ( $c['firstName'] ?? '' ), 30 );
		$last  = self::clip( (string) ( $c['lastName'] ?? '' ), 30 );
		$name  = self::clip( (string) ( $c['name'] ?? '' ), 50 );
		if ( '' === $name && ( '' !== $first || '' !== $last ) ) {
			$name = self::clip( trim( $first . ' ' . $last ), 50 );
		}
		if ( '' !== $name ) {
			$p['name'] = $name;
		}
		if ( '' !== $first ) {
			$p['firstName'] = $first;
		}
		if ( '' !== $last ) {
			$p['lastName'] = $last;
		}

		$email = self::clip( strtolower( trim( (string) ( $c['email'] ?? '' ) ) ), 120 );
		if ( '' !== $email ) {
			$p['email'] = $email;
		}

		// Puerto Rico special-case: WooCommerce may store country='PR' with empty state, or country='US' + state='PR'.
		if ( 'PR' === $country && '' === $state ) {
			$state = 'PR';
		}
		if ( '' !== $country ) {
			$p['country'] = self::clip( $country, 60 );
		}
		if ( '' !== $state ) {
			$p['state'] = self::clip( $state, 40 );
		}

		$city = self::clip( (string) ( $c['city'] ?? '' ), 60 );
		if ( '' !== $city ) {
			$p['city'] = $city;
		}

		$address = self::clip( (string) ( $c['address'] ?? '' ), 240 );
		if ( '' !== $address ) {
			$p['address'] = $address;
		}

		$event = trim( (string) ( $c['event'] ?? '' ) );
		if ( '' !== $event && 'general' !== $event ) {
			$p['event'] = $event;
		}

		$order = self::clip( (string) ( $c['order'] ?? '' ), 48 );
		if ( '' !== $order ) {
			$p['order'] = $order;
		}

		if ( isset( $c['amount'] ) && '' !== trim( (string) $c['amount'] ) ) {
			$amt = trim( (string) $c['amount'] );
			if ( is_numeric( $amt ) ) {
				$p['amount']   = number_format( (float) $amt, 2, '.', '' );
				$p['currency'] = self::clip( strtoupper( trim( (string) ( $c['currency'] ?? 'USD' ) ) ) ?: 'USD', 12 );
			}
		}

		$checkout_url = trim( (string) ( $c['checkoutUrl'] ?? '' ) );
		if ( '' !== $checkout_url && preg_match( '#^https?://\S+$#i', $checkout_url ) ) {
			$p['checkoutUrl'] = substr( $checkout_url, 0, 500 );
		}

		$store = self::clip( preg_replace( '/^www\./i', '', strtolower( trim( (string) ( $c['store'] ?? '' ) ) ) ), 80 );
		if ( '' !== $store ) {
			$p['store'] = $store;
		}

		$source = self::resolve_ad_source(
			(string) ( $c['source'] ?? '' ),
			(string) ( $c['placement'] ?? '' ),
			$landing_params
		);
		if ( '' !== $source ) {
			$p['source'] = $source;
		}

		$campaign = trim( (string) ( $c['campaign'] ?? '' ) );
		if ( self::is_placeholder( $campaign ) ) {
			$campaign = (string) ( $landing_params['utm_campaign'] ?? '' );
		}
		if ( ! self::is_placeholder( $campaign ) ) {
			$p['campaign'] = self::clip( $campaign, 120 );
		}

		$ad = trim( (string) ( $c['ad'] ?? '' ) );
		if ( self::is_placeholder( $ad ) ) {
			$ad = (string) ( $landing_params['ad_name'] ?? ( $landing_params['utm_content'] ?? '' ) );
		}
		if ( ! self::is_placeholder( $ad ) ) {
			$p['ad'] = self::clip( $ad, 120 );
		}

		$demand = self::clip( (string) ( $c['demand'] ?? '' ), 300 );
		if ( '' !== $demand ) {
			$p['demand'] = $demand;
		}

		if ( ! empty( $c['tags'] ) && is_array( $c['tags'] ) ) {
			$tags = array();
			foreach ( $c['tags'] as $t ) {
				$t = self::clip( (string) $t, 30 );
				if ( '' !== $t && ! in_array( $t, $tags, true ) ) {
					$tags[] = $t;
				}
				if ( count( $tags ) >= 8 ) {
					break;
				}
			}
			if ( $tags ) {
				$p['tags'] = implode( ',', $tags );
			}
		}

		return self::origin() . '/#new-customer?' . http_build_query( $p, '', '&', PHP_QUERY_RFC3986 );
	}
}

/** Wrapper so Url_Builder works both inside WordPress and in standalone PHP unit tests. */
function wp_parse_url_safe( string $url, int $component = -1 ) {
	if ( function_exists( 'wp_parse_url' ) ) {
		return wp_parse_url( $url, $component );
	}
	return parse_url( $url, $component );
}

// =========================================================================
// Strictly admin-only runtime: ZERO overhead on buyer storefront (aws187).
// =========================================================================
if ( ! function_exists( 'is_admin' ) || ! is_admin() ) {
	return;
}

final class Admin_Integration {

	private const CAP         = 'manage_woocommerce';
	private const AJAX_ACTION = 'vc_scrm_jump_batch';
	private const NONCE_KEY   = 'vc_scrm_jump_nonce';

	/** @var array<int, array<string,mixed>|null> */
	private static array $visit_cache = array();

	private static ?bool $visits_table_exists = null;

	public static function register(): void {
		add_action( 'admin_footer', array( self::class, 'render_page_enhancer' ), 99 );
		add_action( 'admin_head', array( self::class, 'render_styles' ), 99 );
		add_action( 'wp_ajax_' . self::AJAX_ACTION, array( self::class, 'ajax_batch' ) );

		// Orders list (HPOS): append phone icon in the 操作 column without modifying peptide-core.
		add_action( 'manage_woocommerce_page_wc-orders_custom_column', array( self::class, 'order_list_cell' ), 30, 2 );

		// WooCommerce native order edit fallback (?pc_native=1).
		add_action( 'woocommerce_admin_order_data_after_billing_address', array( self::class, 'native_order_billing' ), 20 );
		add_action( 'woocommerce_admin_order_data_after_shipping_address', array( self::class, 'native_order_shipping' ), 20 );
	}

	private static function can_use(): bool {
		return function_exists( 'current_user_can' ) && current_user_can( self::CAP );
	}

	private static function store_domain(): string {
		$host = (string) wp_parse_url( home_url( '/' ), PHP_URL_HOST );
		return preg_replace( '/^www\./i', '', strtolower( $host ) );
	}

	private static function has_visits_table(): bool {
		if ( null !== self::$visits_table_exists ) {
			return self::$visits_table_exists;
		}
		global $wpdb;
		$table                     = $wpdb->prefix . 'pc_track_visits';
		self::$visits_table_exists = ( $table === $wpdb->get_var( $wpdb->prepare( 'SHOW TABLES LIKE %s', $table ) ) ); // phpcs:ignore WordPress.DB.DirectDatabaseQuery
		return self::$visits_table_exists;
	}

	/**
	 * Read latest attribution visit row for an order (read-only).
	 *
	 * @return array<string,mixed>|null
	 */
	private static function order_visit( \WC_Order $order ): ?array {
		$oid = (int) $order->get_id();
		if ( array_key_exists( $oid, self::$visit_cache ) ) {
			return self::$visit_cache[ $oid ];
		}
		if ( ! self::has_visits_table() ) {
			self::$visit_cache[ $oid ] = null;
			return null;
		}
		global $wpdb;
		$table    = $wpdb->prefix . 'pc_track_visits';
		$visit_id = (int) $order->get_meta( '_pc_track_visit' );
		$row      = null;
		if ( $visit_id > 0 ) {
			$row = $wpdb->get_row(
				$wpdb->prepare(
					"SELECT utm_source, utm_medium, utm_campaign, utm_content, placement, ad_name, attribution_host, attribution_path, attribution_query FROM {$table} WHERE id = %d", // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
					$visit_id
				),
				ARRAY_A
			); // phpcs:ignore WordPress.DB.DirectDatabaseQuery
		}
		if ( ! is_array( $row ) ) {
			$visitor_id = (int) $order->get_meta( '_pc_track_visitor' );
			if ( $visitor_id > 0 ) {
				$created_ms = $order->get_date_created() ? ( $order->get_date_created()->getTimestamp() * 1000 + 60000 ) : PHP_INT_MAX;
				$row        = $wpdb->get_row(
					$wpdb->prepare(
						"SELECT utm_source, utm_medium, utm_campaign, utm_content, placement, ad_name, attribution_host, attribution_path, attribution_query FROM {$table} WHERE visitor_id = %d AND start_ms <= %d ORDER BY start_ms DESC LIMIT 1", // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
						$visitor_id,
						$created_ms
					),
					ARRAY_A
				); // phpcs:ignore WordPress.DB.DirectDatabaseQuery
			}
		}
		self::$visit_cache[ $oid ] = is_array( $row ) ? $row : null;
		return self::$visit_cache[ $oid ];
	}

	/**
	 * Read latest attribution visit row for an abandoned recovery record via session_key -> visitor.
	 *
	 * @return array<string,mixed>|null
	 */
	private static function session_visit( string $session_key ): ?array {
		if ( '' === $session_key || ! self::has_visits_table() ) {
			return null;
		}
		global $wpdb;
		$v_table = $wpdb->prefix . 'pc_track_visitors';
		if ( $v_table !== $wpdb->get_var( $wpdb->prepare( 'SHOW TABLES LIKE %s', $v_table ) ) ) { // phpcs:ignore WordPress.DB.DirectDatabaseQuery
			return null;
		}
		$visitor_id = (int) $wpdb->get_var(
			$wpdb->prepare( "SELECT id FROM {$v_table} WHERE cart_key = %s ORDER BY last_ms DESC LIMIT 1", $session_key ) // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
		); // phpcs:ignore WordPress.DB.DirectDatabaseQuery
		if ( $visitor_id <= 0 ) {
			return null;
		}
		$t   = $wpdb->prefix . 'pc_track_visits';
		$row = $wpdb->get_row(
			$wpdb->prepare(
				"SELECT utm_source, utm_medium, utm_campaign, utm_content, placement, ad_name, attribution_host, attribution_path, attribution_query FROM {$t} WHERE visitor_id = %d ORDER BY start_ms DESC LIMIT 1", // phpcs:ignore WordPress.DB.PreparedSQL.InterpolatedNotPrepared
				$visitor_id
			),
			ARRAY_A
		); // phpcs:ignore WordPress.DB.DirectDatabaseQuery
		return is_array( $row ) ? $row : null;
	}

	/**
	 * Build jump entry ({phone, digits, url}) for a WooCommerce order and address side ('shipping'|'billing').
	 *
	 * @return array{phone:string,digits:string,url:string}|null
	 */
	public static function order_entry( \WC_Order $order, string $side = 'shipping', bool $force_abandoned = false ): ?array {
		$use_billing = ( 'billing' === $side );
		$raw_phone   = $use_billing
			? (string) $order->get_billing_phone()
			: ( (string) $order->get_shipping_phone() ?: (string) $order->get_billing_phone() );
		$raw_phone   = trim( $raw_phone );
		if ( '' === $raw_phone ) {
			return null;
		}

		$get_field = static function ( string $field ) use ( $order, $use_billing ): string {
			$primary  = $use_billing ? "get_billing_{$field}" : "get_shipping_{$field}";
			$fallback = $use_billing ? "get_shipping_{$field}" : "get_billing_{$field}";
			$val      = trim( (string) $order->{$primary}() );
			return '' !== $val ? $val : trim( (string) $order->{$fallback}() );
		};

		$first   = $get_field( 'first_name' );
		$last    = $get_field( 'last_name' );
		$country = strtoupper( $get_field( 'country' ) );
		$state   = $get_field( 'state' );
		$city    = $get_field( 'city' );
		$addr1   = $get_field( 'address_1' );
		$addr2   = $get_field( 'address_2' );
		$address = trim( $addr1 . ( '' !== $addr2 ? ', ' . $addr2 : '' ) );

		$status = $order->get_status();
		if ( $force_abandoned ) {
			$event = 'abandoned_checkout';
		} elseif ( $order->is_paid() ) {
			$event = 'order_paid';
		} elseif ( in_array( $status, array( 'checkout-draft', 'pending', 'failed', 'cancelled' ), true ) ) {
			$event = 'abandoned_checkout';
		} else {
			$event = 'order_created';
		}

		$checkout_url = '';
		if ( ! $order->is_paid() && method_exists( $order, 'get_checkout_payment_url' ) ) {
			$checkout_url = (string) $order->get_checkout_payment_url();
		}

		$visit       = self::order_visit( $order );
		$landing_url = trim( (string) $order->get_meta( '_wc_order_attribution_session_entry' ) );
		$extra_query = is_array( $visit ) ? (string) ( $visit['attribution_query'] ?? '' ) : '';
		$placement   = is_array( $visit ) ? (string) ( $visit['placement'] ?? '' ) : '';
		$utm_source  = trim( (string) $order->get_meta( '_wc_order_attribution_utm_source' ) );
		if ( '' === $utm_source && is_array( $visit ) ) {
			$utm_source = (string) ( $visit['utm_source'] ?? '' );
		}
		$campaign = trim( (string) ( $order->get_meta( '_wc_order_attribution_utm_campaign' ) ?: $order->get_meta( '_wc_order_attribution_utm_id' ) ) );
		if ( '' === $campaign && is_array( $visit ) ) {
			$campaign = (string) ( $visit['utm_campaign'] ?? '' );
		}
		$ad = is_array( $visit ) ? (string) ( $visit['ad_name'] ?? '' ) : '';
		if ( '' === $ad ) {
			$ad = trim( (string) $order->get_meta( '_wc_order_attribution_utm_content' ) );
		}
		if ( '' === $ad && is_array( $visit ) ) {
			$ad = (string) ( $visit['utm_content'] ?? '' );
		}

		$seller_note = trim( (string) $order->get_meta( '_pc_seller_note' ) );
		$demand      = '' !== $seller_note ? $seller_note : trim( (string) $order->get_customer_note() );
		$raw_tags    = $order->get_meta( '_pc_order_tags' );
		$tags        = is_array( $raw_tags ) ? array_values( array_filter( array_map( 'strval', $raw_tags ) ) ) : array();

		$url = Url_Builder::build(
			array(
				'phone'       => $raw_phone,
				'firstName'   => $first,
				'lastName'    => $last,
				'name'        => trim( $first . ' ' . $last ),
				'email'       => (string) $order->get_billing_email(),
				'country'     => $country,
				'state'       => $state,
				'city'        => $city,
				'address'     => $address,
				'event'       => $event,
				'order'       => '#' . $order->get_order_number(),
				'amount'      => (string) $order->get_total(),
				'currency'    => (string) $order->get_currency(),
				'checkoutUrl' => $checkout_url,
				'store'       => self::store_domain(),
				'source'      => $utm_source,
				'placement'   => $placement,
				'landingUrl'  => $landing_url,
				'extraQuery'  => $extra_query,
				'campaign'    => $campaign,
				'ad'          => $ad,
				'demand'      => $demand,
				'tags'        => $tags,
			)
		);
		if ( '' === $url ) {
			return null;
		}

		return array(
			'phone'  => $raw_phone,
			'digits' => Url_Builder::digits_only( $raw_phone ),
			'url'    => $url,
		);
	}

	/**
	 * Build jump entry for an unsubmitted abandoned checkout record (wp_pc_recovery).
	 *
	 * @return array{phone:string,digits:string,url:string}|null
	 */
	public static function recovery_record_entry( int $rec_id, string $side = 'shipping' ): ?array {
		if ( $rec_id <= 0 || ! class_exists( '\PeptideCore\Recovery' ) || ! class_exists( '\PeptideCore\Recovery_Items' ) ) {
			return null;
		}
		$rec = \PeptideCore\Recovery::get_record( $rec_id );
		if ( ! is_array( $rec ) ) {
			return null;
		}
		$sd   = \PeptideCore\Recovery_Items::session_data( (string) ( $rec['session_key'] ?? '' ) );
		$ship = is_array( $sd['shipping'] ?? null ) ? $sd['shipping'] : array();
		$bill = is_array( $sd['billing'] ?? null ) ? $sd['billing'] : array();
		$pri  = 'billing' === $side ? $bill : $ship;
		$fb   = 'billing' === $side ? $ship : $bill;

		$raw_phone = trim( (string) ( $pri['phone'] ?? '' ) );
		if ( '' === $raw_phone ) {
			$raw_phone = trim( (string) ( $fb['phone'] ?? '' ) );
		}
		if ( '' === $raw_phone ) {
			return null;
		}

		$pick = static function ( string $k ) use ( $pri, $fb ): string {
			$v = trim( (string) ( $pri[ $k ] ?? '' ) );
			return '' !== $v ? $v : trim( (string) ( $fb[ $k ] ?? '' ) );
		};

		$first   = $pick( 'first_name' );
		$last    = $pick( 'last_name' );
		$name    = trim( $first . ' ' . $last );
		if ( '' === $name ) {
			$name = trim( (string) ( $rec['name'] ?? '' ) );
		}
		$country = strtoupper( $pick( 'country' ) ?: (string) ( $rec['country'] ?? '' ) );
		$state   = $pick( 'state' );
		$city    = $pick( 'city' );
		$addr1   = $pick( 'address_1' );
		$addr2   = $pick( 'address_2' );
		$address = trim( $addr1 . ( '' !== $addr2 ? ', ' . $addr2 : '' ) );
		$email   = $pick( 'email' ) ?: (string) ( $rec['email'] ?? '' );

		$amount   = '' !== (string) ( $rec['total'] ?? '' ) ? (string) $rec['total'] : (string) ( $rec['subtotal'] ?? '' );
		$currency = (string) ( ( $rec['currency'] ?? '' ) ?: ( function_exists( 'get_woocommerce_currency' ) ? get_woocommerce_currency() : 'USD' ) );
		$visit    = self::session_visit( (string) ( $rec['session_key'] ?? '' ) );

		$url = Url_Builder::build(
			array(
				'phone'       => $raw_phone,
				'firstName'   => $first,
				'lastName'    => $last,
				'name'        => $name,
				'email'       => $email,
				'country'     => $country,
				'state'       => $state,
				'city'        => $city,
				'address'     => $address,
				'event'       => 'abandoned_checkout',
				'order'       => 'REC-' . $rec_id,
				'amount'      => $amount,
				'currency'    => $currency,
				'checkoutUrl' => \PeptideCore\Recovery::recover_url( $rec ),
				'store'       => self::store_domain(),
				'source'      => is_array( $visit ) ? (string) ( $visit['utm_source'] ?? '' ) : '',
				'placement'   => is_array( $visit ) ? (string) ( $visit['placement'] ?? '' ) : '',
				'extraQuery'  => is_array( $visit ) ? (string) ( $visit['attribution_query'] ?? '' ) : '',
				'campaign'    => is_array( $visit ) ? (string) ( $visit['utm_campaign'] ?? '' ) : '',
				'ad'          => is_array( $visit ) ? (string) ( ( $visit['ad_name'] ?? '' ) ?: ( $visit['utm_content'] ?? '' ) ) : '',
				'demand'      => trim( (string) ( $rec['note'] ?? '' ) ),
			)
		);
		if ( '' === $url ) {
			return null;
		}

		return array(
			'phone'  => $raw_phone,
			'digits' => Url_Builder::digits_only( $raw_phone ),
			'url'    => $url,
		);
	}

	private static function phone_svg(): string {
		return '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true" focusable="false">'
			. '<path d="M6.62 10.79a15.05 15.05 0 0 0 6.59 6.59l2.2-2.2a1 1 0 0 1 1.01-.24 11.36 11.36 0 0 0 3.58.57 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1 11.36 11.36 0 0 0 .57 3.58 1 1 0 0 1-.25 1.01l-2.2 2.2z"/>'
			. '</svg>';
	}

	private static function current_page_slug(): string {
		// phpcs:ignore WordPress.Security.NonceVerification.Recommended
		return isset( $_GET['page'] ) && is_scalar( $_GET['page'] ) ? sanitize_key( (string) wp_unslash( $_GET['page'] ) ) : '';
	}

	private static function is_target_page(): bool {
		$page = self::current_page_slug();
		return in_array( $page, array( 'pc-order', 'pc-recovery', 'wc-orders' ), true );
	}

	/**
	 * Append SCRM jump icon inside the Orders list "操作" column (priority 30, right after peptide-core's priority 20).
	 */
	public static function order_list_cell( $column, $order ): void {
		if ( 'pc_ops' !== $column || ! $order instanceof \WC_Order || ! self::can_use() ) {
			return;
		}
		$entry = self::order_entry( $order, 'shipping', false );
		if ( ! $entry ) {
			return;
		}
		echo '<a class="vc-scrm-jump-op" href="' . esc_url( $entry['url'] ) . '" target="wa_scrm_desk" title="跳转 WA Desk SCRM 一键建档 / 打开聊天" aria-label="跳转 WA Desk SCRM 一键建档">'
			. self::phone_svg() // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped
			. '</a>';
	}

	/** Fallback link on WooCommerce native edit-order screen (?pc_native=1). */
	public static function native_order_billing( $order ): void {
		if ( ! $order instanceof \WC_Order || ! self::can_use() ) {
			return;
		}
		$entry = self::order_entry( $order, 'billing', false );
		if ( ! $entry ) {
			return;
		}
		echo '<p class="vc-scrm-native-row"><a class="vc-scrm-jump-pill" href="' . esc_url( $entry['url'] ) . '" target="wa_scrm_desk" title="跳转 WA Desk SCRM 一键建档 / 打开聊天">'
			. self::phone_svg() // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped
			. '<span>SCRM 一键建档（账单电话）</span></a></p>';
	}

	public static function native_order_shipping( $order ): void {
		if ( ! $order instanceof \WC_Order || ! self::can_use() ) {
			return;
		}
		$entry = self::order_entry( $order, 'shipping', false );
		if ( ! $entry ) {
			return;
		}
		echo '<p class="vc-scrm-native-row"><a class="vc-scrm-jump-pill" href="' . esc_url( $entry['url'] ) . '" target="wa_scrm_desk" title="跳转 WA Desk SCRM 一键建档 / 打开聊天">'
			. self::phone_svg() // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped
			. '<span>SCRM 一键建档（收货电话）</span></a></p>';
	}

	/** Batch AJAX endpoint for pc-recovery list view (max 60 IDs per request, read-only). */
	public static function ajax_batch(): void {
		if ( ! self::can_use() ) {
			wp_send_json_error( array( 'error' => 'forbidden' ), 403 );
		}
		check_ajax_referer( self::NONCE_KEY, 'nonce' );

		$raw_orders = isset( $_POST['orders'] ) ? (array) wp_unslash( $_POST['orders'] ) : array();
		$raw_recs   = isset( $_POST['recs'] ) ? (array) wp_unslash( $_POST['recs'] ) : array();
		$out        = array();

		foreach ( array_slice( array_unique( array_map( 'absint', $raw_orders ) ), 0, 60 ) as $oid ) {
			if ( $oid <= 0 || ! function_exists( 'wc_get_order' ) ) {
				continue;
			}
			$o = wc_get_order( $oid );
			if ( $o instanceof \WC_Order ) {
				$entry = self::order_entry( $o, 'shipping', true );
				if ( $entry ) {
					$out[ 'view:' . $oid ] = $entry['url'];
				}
			}
		}

		foreach ( array_slice( array_unique( array_map( 'absint', $raw_recs ) ), 0, 60 ) as $rid ) {
			if ( $rid <= 0 ) {
				continue;
			}
			$entry = self::recovery_record_entry( $rid, 'shipping' );
			if ( $entry ) {
				$out[ 'rec:' . $rid ] = $entry['url'];
			}
		}

		wp_send_json_success( array( 'urls' => $out ) );
	}

	public static function render_styles(): void {
		if ( ! self::can_use() || ! self::is_target_page() ) {
			return;
		}
		?>
<style id="vc-scrm-jump-css">
.vc-scrm-jump-btn{display:inline-flex!important;align-items:center;justify-content:center;width:22px;height:22px;margin-left:8px;border-radius:999px;background:#25d366;color:#fff!important;text-decoration:none!important;vertical-align:middle;line-height:1;box-shadow:0 1px 2px rgba(37,211,102,.32);transition:background .15s ease,transform .15s ease;pointer-events:auto!important;flex:0 0 auto}
.vc-scrm-jump-btn:hover,.vc-scrm-jump-btn:focus{background:#1da851;color:#fff!important;transform:translateY(-1px);outline:none;box-shadow:0 2px 6px rgba(29,168,81,.36)}
.vc-scrm-jump-btn svg{display:block;width:12px;height:12px}
.vc-scrm-phone-wrap{display:inline-flex;align-items:center;gap:2px;flex-wrap:nowrap}
.wp-list-table .column-pc_ops{width:auto!important;min-width:132px}
.wp-list-table td.column-pc_ops{white-space:nowrap}
.vc-scrm-jump-op{display:inline-flex!important;align-items:center;justify-content:center;width:26px;height:26px;margin-left:2px;border-radius:6px;background:#e8f8ee;color:#128c45!important;text-decoration:none!important;vertical-align:middle;transition:background .15s ease,color .15s ease;pointer-events:auto!important}
.vc-scrm-jump-op:hover,.vc-scrm-jump-op:focus{background:#25d366;color:#fff!important;outline:none}
.vc-scrm-jump-op svg{display:block;width:14px;height:14px}
.pc-rc-phone{white-space:nowrap}
.vc-scrm-native-row{margin:8px 0 0!important}
.vc-scrm-jump-pill{display:inline-flex!important;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;background:#25d366;color:#fff!important;font-size:12px;font-weight:500;text-decoration:none!important;line-height:1.4;pointer-events:auto!important}
.vc-scrm-jump-pill:hover{background:#1da851;color:#fff!important}
</style>
		<?php
	}

	public static function render_page_enhancer(): void {
		if ( ! self::can_use() ) {
			return;
		}
		$page = self::current_page_slug();
		if ( 'pc-order' !== $page && 'pc-recovery' !== $page ) {
			return;
		}

		$payload = null;
		// phpcs:disable WordPress.Security.NonceVerification.Recommended
		if ( 'pc-order' === $page ) {
			$oid = absint( $_GET['id'] ?? 0 );
			$o   = ( $oid > 0 && function_exists( 'wc_get_order' ) ) ? wc_get_order( $oid ) : null;
			if ( $o instanceof \WC_Order ) {
				$ship = self::order_entry( $o, 'shipping', false );
				$bill = self::order_entry( $o, 'billing', false );
				if ( $ship || $bill ) {
					$payload = array(
						'mode'     => 'pc-order',
						'shipping' => $ship,
						'billing'  => $bill,
					);
				}
			}
		} elseif ( 'pc-recovery' === $page ) {
			$view = absint( $_GET['view'] ?? 0 );
			$rec  = absint( $_GET['rec'] ?? 0 );
			if ( $view > 0 && function_exists( 'wc_get_order' ) ) {
				$o = wc_get_order( $view );
				if ( $o instanceof \WC_Order ) {
					$ship = self::order_entry( $o, 'shipping', true );
					$bill = self::order_entry( $o, 'billing', true );
					if ( $ship || $bill ) {
						$payload = array(
							'mode'     => 'pc-recovery-detail',
							'primary'  => $ship ?: $bill,
							'shipping' => $ship,
							'billing'  => $bill,
						);
					}
				}
			} elseif ( $rec > 0 ) {
				$ship = self::recovery_record_entry( $rec, 'shipping' );
				$bill = self::recovery_record_entry( $rec, 'billing' );
				if ( $ship || $bill ) {
					$payload = array(
						'mode'     => 'pc-recovery-detail',
						'primary'  => $ship ?: $bill,
						'shipping' => $ship,
						'billing'  => $bill,
					);
				}
			} else {
				$payload = array(
					'mode'    => 'pc-recovery-list',
					'ajaxUrl' => admin_url( 'admin-ajax.php' ),
					'action'  => self::AJAX_ACTION,
					'nonce'   => wp_create_nonce( self::NONCE_KEY ),
				);
			}
		}
		// phpcs:enable

		if ( ! $payload ) {
			return;
		}
		?>
<script id="vc-scrm-jump-js">
(function(){
	var cfg = <?php echo wp_json_encode( $payload ); ?>;
	var SVG = <?php echo wp_json_encode( self::phone_svg() ); ?>;
	var TITLE = '跳转 WA Desk SCRM 一键建档 / 打开聊天';

	function digits(s){ return String(s || '').replace(/\D+/g, ''); }

	function makeLink(url){
		var a = document.createElement('a');
		a.className = 'vc-scrm-jump-btn';
		a.href = url;
		a.target = 'wa_scrm_desk';
		a.title = TITLE;
		a.setAttribute('aria-label', TITLE);
		a.innerHTML = SVG;
		a.addEventListener('click', function(e){ e.stopPropagation(); });
		return a;
	}

	function attachToCell(el, url){
		if (!el || !url || el.querySelector('.vc-scrm-jump-btn')) return;
		el.appendChild(makeLink(url));
	}

	function isPhoneLabel(text){
		var t = String(text || '').trim().toLowerCase().replace(/[:：\s]+$/g, '');
		return t === '电话' || t === '手机' || t === 'phone' || t === 'tel' || t === 'mobile';
	}

	function enhanceOrderDetail(){
		var tables = document.querySelectorAll('.pc-od-two .pc-od-addr');
		var sides = [cfg.shipping, cfg.billing];
		tables.forEach(function(table, idx){
			var entry = sides[idx] || cfg.shipping || cfg.billing;
			if (!entry || !entry.url) return;
			var rows = table.querySelectorAll('tbody tr');
			var matched = null;
			for (var i = 0; i < rows.length; i++){
				var cells = rows[i].querySelectorAll('td');
				if (cells.length < 2) continue;
				if (isPhoneLabel(cells[0].textContent)) { matched = cells[1]; break; }
			}
			if (!matched && entry.digits) {
				for (var j = 0; j < rows.length; j++){
					var btn = rows[j].querySelector('button.pc-od-cp[data-pc-copy]');
					if (btn && digits(btn.getAttribute('data-pc-copy')) === entry.digits) {
						matched = btn.parentNode;
						break;
					}
				}
			}
			if (matched && digits(matched.textContent).length >= 7) {
				attachToCell(matched, entry.url);
			}
		});
	}

	function enhanceRecoveryDetail(){
		// 1. Address cards (shipping / billing)
		var cards = document.querySelectorAll('.pc-rc-addresses .pc-rc-address');
		var sides = [cfg.shipping, cfg.billing];
		cards.forEach(function(card, idx){
			var entry = sides[idx] || cfg.primary;
			if (!entry || !entry.url) return;
			var dts = card.querySelectorAll('dl dt');
			dts.forEach(function(dt){
				if (!isPhoneLabel(dt.textContent)) return;
				var dd = dt.nextElementSibling;
				if (dd && dd.tagName === 'DD' && digits(dd.textContent).length >= 7) {
					attachToCell(dd, entry.url);
				}
			});
		});

		// 2. Sidebar buyer panel phone row
		if (cfg.primary && cfg.primary.url) {
			document.querySelectorAll('.pc-rc-side .pc-rc-kv dt').forEach(function(dt){
				if (!isPhoneLabel(dt.textContent)) return;
				var dd = dt.nextElementSibling;
				if (dd && dd.tagName === 'DD' && digits(dd.textContent).length >= 7) {
					attachToCell(dd, cfg.primary.url);
				}
			});
		}
	}

	function enhanceRecoveryList(){
		var rows = document.querySelectorAll('.pc-rc-table tbody tr');
		if (!rows.length) return;
		var orders = [];
		var recs = [];
		var rowMap = [];
		rows.forEach(function(tr){
			var td = tr.querySelector('td.pc-rc-phone');
			if (!td || digits(td.textContent).length < 7) return;
			var link = tr.querySelector('a.pc-rc-num[href], td.pc-pl-col-act a[href]');
			if (!link) return;
			try {
				var u = new URL(link.href, window.location.origin);
				var v = parseInt(u.searchParams.get('view') || '0', 10);
				var r = parseInt(u.searchParams.get('rec') || '0', 10);
				if (v > 0) {
					orders.push(v);
					rowMap.push({ key: 'view:' + v, td: td });
				} else if (r > 0) {
					recs.push(r);
					rowMap.push({ key: 'rec:' + r, td: td });
				}
			} catch (e) {}
		});
		if (!rowMap.length) return;

		var body = new URLSearchParams();
		body.set('action', cfg.action);
		body.set('nonce', cfg.nonce);
		orders.forEach(function(id){ body.append('orders[]', String(id)); });
		recs.forEach(function(id){ body.append('recs[]', String(id)); });

		fetch(cfg.ajaxUrl, {
			method: 'POST',
			credentials: 'same-origin',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
			body: body.toString()
		}).then(function(res){ return res.ok ? res.json() : null; }).then(function(data){
			if (!data || !data.success || !data.data || !data.data.urls) return;
			var urls = data.data.urls;
			rowMap.forEach(function(item){
				if (urls[item.key]) attachToCell(item.td, urls[item.key]);
			});
		}).catch(function(){});
	}

	function run(){
		if (cfg.mode === 'pc-order') enhanceOrderDetail();
		else if (cfg.mode === 'pc-recovery-detail') enhanceRecoveryDetail();
		else if (cfg.mode === 'pc-recovery-list') enhanceRecoveryList();
	}

	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
	else run();
})();
</script>
		<?php
	}
}

add_action( 'plugins_loaded', array( Admin_Integration::class, 'register' ), 30 );
