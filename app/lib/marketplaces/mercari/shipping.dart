import 'package:material_ui/material_ui.dart';

import '../../core/api.dart';
import '../../widgets/info_tip.dart';
import '../special.dart';

/// How Mercari listings ship: with its label or the seller's own, and who pays for it.
class MercariShippingSettings implements ExtraSettings {
  MercariShippingSettings(this.account);
  final Account account;

  late final _saved = account.settings['mercari'] as Map?;
  // As Mercari's own form starts out.
  late bool _freeShipping = _saved?['freeShipping'] as bool? ?? true;
  late bool _ownLabel = _saved?['ownLabel'] as bool? ?? false;
  bool _edited = false;

  @override
  void expect() {}

  @override
  Widget build(VoidCallback onEdited) => _Shipping(this, onEdited);

  @override
  Map<String, Object?>? toSave() => _edited || _saved != null
      ? {
          'mercari': {'freeShipping': _freeShipping, 'ownLabel': _ownLabel},
        }
      : null;

  @override
  void dispose() {}
}

class _Shipping extends StatefulWidget {
  const _Shipping(this.values, this.onEdited);
  final MercariShippingSettings values;
  final VoidCallback onEdited;

  @override
  State<_Shipping> createState() => _ShippingState();
}

class _ShippingState extends State<_Shipping> {
  Widget _menu(String label, bool value, String yes, String no, void Function(bool) set, {String? help}) =>
      DropdownButtonFormField<bool>(
        initialValue: value,
        isExpanded: true,
        decoration: InputDecoration(
          labelText: label, // It takes the place of the arrow.
          suffixIcon: help == null
              ? null
              : Row(mainAxisSize: MainAxisSize.min, children: [InfoTip(help), const Icon(Icons.arrow_drop_down)]),
        ),
        items: [
          DropdownMenuItem(value: true, child: Text(yes)),
          DropdownMenuItem(value: false, child: Text(no)),
        ],
        onChanged: (v) {
          if (v == null) return;
          setState(() {
            set(v);
            widget.values._edited = true;
          });
          widget.onEdited();
        },
      );

  @override
  Widget build(BuildContext context) {
    final values = widget.values;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: 16,
      children: [
        _menu(
          'Shipping label',
          !values._ownLabel,
          'From Mercari',
          'My own',
          (v) => values._ownLabel = !v,
          help:
              'From Mercari: a prepaid label, emailed to you when the item sells. My own: you buy and print the label.',
        ),
        if (!values._ownLabel)
          _menu(
            'Who pays for shipping',
            values._freeShipping,
            'Me',
            'The buyer',
            (v) => values._freeShipping = v,
            help: 'Me: the label cost comes out of your earnings. Buyers see free shipping.',
          ),
      ],
    );
  }
}
