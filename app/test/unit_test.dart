import 'dart:typed_data';
import 'dart:ui' show Size;

import 'package:flutter_test/flutter_test.dart';
import 'package:openvend/admin/live_sign_in.dart';
import 'package:openvend/core/api.dart';
import 'package:openvend/core/connection.dart';
import 'package:openvend/core/format.dart';
import 'package:openvend/core/marketplaces.dart';
import 'package:openvend/core/session.dart';
import 'package:openvend/marketplaces/ebay/sold_prices.dart';
import 'package:openvend/router.dart';

import 'fake_server.dart';

void main() {
  test('prices survive the trip through a text field', () {
    expect(parseCents('24.5'), 2450);
    expect(parseCents(r'$1,250.00'), 125000);
    expect(parseCents('19.99'), 1999);
    expect(parseCents(''), null);
    expect(parseCents('-3'), null);
    expect(parseCents('abc'), null);
    expect(centsToInput(125000), '1,250.00');
    for (final cents in [0, 5, 850, 1999, 6500, 123456789]) {
      expect(parseCents(centsToInput(cents)), cents);
    }
  });

  test('money drops empty cents', () {
    expect(money(6500, 'USD'), r'$65');
    expect(money(6550, 'USD'), r'$65.50');
    expect(money(null, 'USD'), 'No price');
  });

  test('prices are rounded where a marketplace wants it', () {
    final markets = Markets([Marketplace.fromJson(marketJson('ebay')), Marketplace.fromJson(marketJson('facebook'))]);
    expect(markets.price('facebook', 2500), 2500);
    expect(markets.price('facebook', 1250), 1300);
    expect(markets.price('facebook', 20), 100);
    expect(markets.price('facebook', 0), 0);
    expect(markets.price('facebook', null), null);
    expect(markets.price('ebay', 1250), 1250);
    expect(markets.price('elsewhere', 1250), 1250);
  });

  test('sold prices are searched with what says which item it is', () {
    String? search(String title, {String brand = '', String size = ''}) =>
        soldPricesUrl(title: title, brand: brand, size: size)?.queryParameters['_nkw'];
    expect(
      '${soldPricesUrl(title: 'Wool blanket', brand: 'Pendleton', size: 'Queen')}',
      'https://www.ebay.com/sch/i.html?_nkw=Pendleton+Wool+blanket+Queen&LH_Sold=1&LH_Complete=1',
    );
    // Nothing twice, and nothing that eBay reads as something else.
    expect(
      search("LEVI'S 501 jeans (blue) -new \"rare\" \u{1F525}", brand: "Levi's"),
      "Levi's 501 jeans blue new rare",
    );
    expect(search('Boots size 7.5', brand: 'Dr. Martens', size: '7.5'), 'Dr Martens Boots 7.5');
    expect(search('Vase & bowl', brand: 'Unbranded', size: 'One size'), 'Vase bowl');
    expect(search('Levi\u2019s 501', brand: "Levi's"), "Levi's 501");
    expect(search('Boots', size: 'US 10.5 / EU 44'), 'Boots US 10.5');
    expect(search('Dress', size: 'M (8-10)'), 'Dress M');
    expect(search('Hat', size: '7 1/2'), 'Hat 7 1/2');
    // eBay wants every word in a listing, so a long title is cut, but not the size.
    expect(
      search('one1 two2 three3 four4 five5 six6 seven7 eight8 nine9 XL', size: 'XL'),
      'one1 two2 three3 four4 five5 six6 seven7 eight8 XL',
    );
    expect(search(' ', brand: "Levi's"), isNull);
    expect(search('!!'), isNull);
  });

  test('a sign-in picture gets a buffer of its own', () {
    final picture = readPicture(Uint8List.fromList([0x04, 0x4c, 0x02, 0xd1, 0xff, 0xd8, 0xff]));
    expect(picture.page, const Size(1100, 721));
    expect(picture.jpeg, [0xff, 0xd8, 0xff]);
    // Over plain HTTP, Flutter web decodes the whole buffer and ignores where a view starts.
    expect(picture.jpeg.buffer.lengthInBytes, 3);
  });

  test('server addresses: HTTP at home, HTTPS elsewhere, unless it says', () {
    expect(parseServerAddress(' 10.0.0.5:2290 '), 'http://10.0.0.5:2290');
    expect(parseServerAddress('http://192.168.1.20:2290/items?q=1'), 'http://192.168.1.20:2290');
    expect(parseServerAddress('nas:2290'), 'http://nas:2290');
    expect(parseServerAddress('nas.local'), 'http://nas.local');
    expect(parseServerAddress('172.32.0.1'), 'https://172.32.0.1');
    expect(parseServerAddress('shop.example.com'), 'https://shop.example.com');
    expect(parseServerAddress('http://shop.example.com'), 'http://shop.example.com');
    expect(parseServerAddress('https://nas.local:8443'), 'https://nas.local:8443');
    for (final bad in ['', 'my server', 'ftp://nas', 'http://', 'nas:port']) {
      expect(parseServerAddress(bad), null, reason: bad);
    }
  });

  group('redirects', () {
    const admin = SignedIn(User(id: '1', name: 'Sam', email: 'j@example.com', isAdmin: true));
    const member = SignedIn(User(id: '2', name: 'Robin', email: 'e@example.com', isAdmin: false));
    String? go(SessionState s, String to) => redirectFor(s, Uri.parse(to));

    test('a server without users only shows setup', () {
      expect(go(const SetupRequired(), '/items'), '/welcome');
      expect(go(const SetupRequired(), '/welcome'), null);
    });

    test('login remembers where you were going', () {
      expect(go(const SignedOut(), '/items/abc'), '/login?from=%2Fitems%2Fabc');
      expect(go(admin, '/login?from=%2Fitems%2Fabc'), '/items/abc');
      expect(go(admin, '/login?from=%2F%2Fevil.example'), '/home');
      expect(go(const SignedOut(), '/welcome'), '/login');
    });

    test('admin screens are for admins', () {
      expect(go(admin, '/users'), null);
      expect(go(member, '/users'), '/home');
      expect(go(member, '/workers'), '/home');
      expect(go(member, '/marketplaces'), null);
    });
  });
}
