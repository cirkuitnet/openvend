import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

/// How the items are shown: rows, or large photos.
enum ItemView { list, grid }

const _key = 'items_view';
const _storage = FlutterSecureStorage();

/// What someone chose on this device. Null: rows on a phone, photos on a wide window.
class ItemViewNotifier extends Notifier<ItemView?> {
  @override
  ItemView? build() {
    _restore();
    return null;
  }

  Future<void> _restore() async {
    try {
      final saved = await _storage.read(key: _key);
      if (ref.mounted && state == null) state = ItemView.values.asNameMap()[saved];
    } catch (_) {
      // Only a preference.
    }
  }

  Future<void> choose(ItemView view) async {
    state = view;
    try {
      await _storage.write(key: _key, value: view.name);
    } catch (_) {
      // Lasts until the app is closed, then.
    }
  }
}

final itemViewProvider = NotifierProvider<ItemViewNotifier, ItemView?>(ItemViewNotifier.new);
