import 'dart:typed_data';
import 'dart:ui' show Size;

import 'package:flutter_test/flutter_test.dart';
import 'package:openvend/admin/live_sign_in.dart';
import 'package:openvend/core/api.dart';
import 'package:openvend/core/format.dart';
import 'package:openvend/core/session.dart';
import 'package:openvend/router.dart';

void main() {
  test('prices survive the trip through a text field', () {
    expect(parseCents('24.5'), 2450);
    expect(parseCents(r'$1,250.00'), 125000);
    expect(parseCents('19.99'), 1999);
    expect(parseCents(''), null);
    expect(parseCents('-3'), null);
    expect(parseCents('abc'), null);
    for (final cents in [0, 5, 850, 1999, 6500]) {
      expect(parseCents(centsToInput(cents)), cents);
    }
  });

  test('money drops empty cents', () {
    expect(money(6500, 'USD'), r'$65');
    expect(money(6550, 'USD'), r'$65.50');
    expect(money(null, 'USD'), 'No price');
  });

  test('a sign-in picture gets a buffer of its own', () {
    final picture = readPicture(Uint8List.fromList([0x04, 0x4c, 0x02, 0xd1, 0xff, 0xd8, 0xff]));
    expect(picture.page, const Size(1100, 721));
    expect(picture.jpeg, [0xff, 0xd8, 0xff]);
    // Over plain HTTP, Flutter web decodes the whole buffer and ignores where a view starts.
    expect(picture.jpeg.buffer.lengthInBytes, 3);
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
      expect(go(admin, '/login?from=%2F%2Fevil.example'), '/items');
      expect(go(const SignedOut(), '/welcome'), '/login');
    });

    test('admin screens are for admins', () {
      expect(go(admin, '/users'), null);
      expect(go(member, '/users'), '/items');
      expect(go(member, '/workers'), '/items');
      expect(go(member, '/marketplaces'), null);
    });
  });
}
