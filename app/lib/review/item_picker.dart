import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../widgets/photo_view.dart';
import '../widgets/states.dart';

/// Search the inventory and pick one item.
class ItemPicker extends ConsumerStatefulWidget {
  const ItemPicker({super.key, this.initialText = ''});
  final String initialText;

  @override
  ConsumerState<ItemPicker> createState() => _ItemPickerState();
}

class _ItemPickerState extends ConsumerState<ItemPicker> {
  late final _controller = TextEditingController(text: widget.initialText);
  late String _text = widget.initialText;
  Timer? _debounce;

  @override
  void dispose() {
    _debounce?.cancel();
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final query = (status: null, toFix: false, text: _text, tag: null, filters: noFilters, sort: null);
    return AlertDialog(
      title: const Text('Choose the item'),
      content: SizedBox(
        width: 440,
        height: 420,
        child: Column(
          children: [
            const SizedBox(height: 4),
            TextField(
              controller: _controller,
              autofocus: true,
              decoration: const InputDecoration(
                labelText: 'Search title, SKU, brand or tag',
                prefixIcon: Icon(Icons.search),
              ),
              onChanged: (v) {
                _debounce?.cancel();
                _debounce = Timer(const Duration(milliseconds: 250), () => setState(() => _text = v.trim()));
              },
            ),
            const SizedBox(height: 8),
            Expanded(
              child: AsyncView(
                value: ref.watch(itemsProvider(query)),
                onRetry: () => ref.invalidate(itemsProvider(query)),
                builder: (page) => page.total == 0
                    ? const Center(child: Text('No item matches.'))
                    : ListView(
                        children: [
                          for (final item in page.pages[0] ?? const <ItemSummary>[])
                            ListTile(
                              contentPadding: const EdgeInsets.symmetric(horizontal: 4),
                              leading: ClipRRect(
                                borderRadius: BorderRadius.circular(6),
                                child: SizedBox.square(
                                  dimension: 44,
                                  child: PhotoView(item.coverPhotoUrl, thumbnail: 44),
                                ),
                              ),
                              title: Text(item.title, maxLines: 2, overflow: TextOverflow.ellipsis),
                              subtitle: Text(
                                '${money(item.priceCents, item.currency)}, ${itemStatusLabel(item.status).toLowerCase()}',
                              ),
                              onTap: () => Navigator.pop(context, item),
                            ),
                        ],
                      ),
              ),
            ),
          ],
        ),
      ),
      actions: [TextButton(onPressed: () => Navigator.pop(context), child: const Text('Cancel'))],
    );
  }
}
