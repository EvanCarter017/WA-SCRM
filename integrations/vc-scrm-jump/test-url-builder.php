<?php
declare(strict_types=1);

define( 'ABSPATH', __DIR__ . '/' );
require_once __DIR__ . '/vc-scrm-jump.php';

use VialCoveScrmJump\Url_Builder;

function assert_eq( $expected, $actual, string $label ): void {
	if ( $expected !== $actual ) {
		fwrite( STDERR, "FAIL [{$label}]: expected=" . var_export( $expected, true ) . " actual=" . var_export( $actual, true ) . "\n" );
		exit( 1 );
	}
}

// 1. Phone normalization (critical: bare 10-digit PR 787 must become +1787..., NEVER +7 Russia)
assert_eq( '+17876744579', Url_Builder::normalize_phone( '7876744579', 'PR', '' ), 'bare 10-digit PR' );
assert_eq( '+17876744579', Url_Builder::normalize_phone( '(787) 674-4579', 'US', 'PR' ), 'formatted 10-digit US+PR' );
assert_eq( '+17876744579', Url_Builder::normalize_phone( '17876744579', 'US', 'PR' ), '11-digit NANP no plus' );
assert_eq( '+17876744579', Url_Builder::normalize_phone( '+1 787-674-4579', 'US', 'PR' ), 'E.164 with punctuation' );
assert_eq( '+447911123456', Url_Builder::normalize_phone( '07911 123456', 'GB', '' ), 'UK trunk zero' );
assert_eq( '+525512345678', Url_Builder::normalize_phone( '00525512345678', 'MX', '' ), '00 international prefix' );
assert_eq( '', Url_Builder::normalize_phone( '123', 'US', '' ), 'too short phone rejected' );

// 2. Meta FB vs IG source resolution via placement priority
$lp_ig = Url_Builder::parse_query_params( 'https://www.dalhoben.com/p/?utm_source=fb&placement=Instagram_Reels&utm_campaign=123&ad_name=MG_IG_01' );
assert_eq( 'ig', Url_Builder::resolve_ad_source( 'fb', '', $lp_ig ), 'IG placement overrides utm_source=fb' );

$lp_fb = Url_Builder::parse_query_params( 'https://www.dalhoben.com/p/?utm_source=fb&placement=Facebook_Mobile_Reels&utm_campaign=123&ad_name=MG_FB_01' );
assert_eq( 'fb', Url_Builder::resolve_ad_source( 'fb', '', $lp_fb ), 'FB placement stays fb' );
assert_eq( 'ig', Url_Builder::resolve_ad_source( 'fb', 'Instagram_Stories', array() ), 'explicit placement overrides raw source' );
assert_eq( '', Url_Builder::resolve_ad_source( '{{site_source_name}}', '', array() ), 'placeholder ignored' );

// 3. Full URL generation matching storefront-push-api.md sample
$url = Url_Builder::build(
	array(
		'phone'      => '(787) 674-4579',
		'firstName'  => 'Michael',
		'lastName'   => 'Reyes Garcia',
		'email'      => 'Buyer@Example.com',
		'country'    => 'PR',
		'state'      => '',
		'city'       => 'las piedras',
		'address'    => '52 Calle Luis Pales Matos',
		'event'      => 'order_paid',
		'order'      => '#10482',
		'amount'     => '382',
		'currency'   => 'usd',
		'store'      => 'www.dalhoben.com',
		'source'     => 'fb',
		'landingUrl' => 'https://www.dalhoben.com/product-category/bestselling/?utm_source=fb&utm_medium=paid&utm_campaign=120256561976470285&placement=Instagram_Reels&ad_name=MG_PR_ABO_C0008_SingleMedia_1128',
		'demand'     => '老站两单合并转入',
		'tags'       => array( '老站转入', '两单合包', '老站转入' ),
	)
);
assert_eq( true, str_starts_with( $url, 'https://scrm.lunhuiyan.com/#new-customer?' ), 'URL prefix' );
$qs = substr( $url, strlen( 'https://scrm.lunhuiyan.com/#new-customer?' ) );
$q  = array();
parse_str( $qs, $q );
assert_eq( '+17876744579', $q['phone'] ?? '', 'phone' );
assert_eq( 'Michael Reyes Garcia', $q['name'] ?? '', 'name' );
assert_eq( 'PR', $q['country'] ?? '', 'country' );
assert_eq( 'PR', $q['state'] ?? '', 'state auto-filled for PR' );
assert_eq( 'buyer@example.com', $q['email'] ?? '', 'email lowercased' );
assert_eq( 'order_paid', $q['event'] ?? '', 'event' );
assert_eq( '382.00', $q['amount'] ?? '', 'amount normalized' );
assert_eq( 'USD', $q['currency'] ?? '', 'currency uppercased' );
assert_eq( 'dalhoben.com', $q['store'] ?? '', 'store stripped www.' );
assert_eq( 'ig', $q['source'] ?? '', 'source resolved to ig via placement' );
assert_eq( '120256561976470285', $q['campaign'] ?? '', 'campaign parsed from landingUrl' );
assert_eq( 'MG_PR_ABO_C0008_SingleMedia_1128', $q['ad'] ?? '', 'ad parsed from landingUrl' );
assert_eq( '老站转入,两单合包', $q['tags'] ?? '', 'tags deduplicated' );

echo "ALL UNIT TESTS PASSED\n";
echo "Sample URL:\n{$url}\n";
