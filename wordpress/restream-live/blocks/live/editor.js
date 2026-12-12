/* Restream Live block (editor). Plain JavaScript, no build step. Labels come from PHP (window.restreamLiveEditor). */
( function ( blocks, element, blockEditor, components ) {
	'use strict';
	var el = element.createElement;
	var L = window.restreamLiveEditor || {};
	var InspectorControls = blockEditor.InspectorControls;
	var useBlockProps = blockEditor.useBlockProps;
	var PanelBody = components.PanelBody;
	var TextControl = components.TextControl;
	var TextareaControl = components.TextareaControl;
	var SelectControl = components.SelectControl;

	blocks.registerBlockType( 'restream/live', {
		title: L.title || 'Restream Live',
		description: L.description,
		edit: function ( props ) {
			var a = props.attributes;
			var set = function ( key ) {
				return function ( v ) {
					var o = {};
					o[ key ] = v;
					props.setAttributes( o );
				};
			};
			var hasStream = !! a.stream || !! L.hasDefault;
			var controls = [
				el( TextControl, { key: 's', label: L.stream, help: L.streamHelp, value: a.stream, onChange: set( 'stream' ), __nextHasNoMarginBottom: true } ),
				el( SelectControl, {
					key: 'o',
					label: L.offline,
					value: a.offline,
					onChange: set( 'offline' ),
					options: [
						{ value: '', label: L.useDefault },
						{ value: 'message', label: L.showMessage },
						{ value: 'image', label: L.showImage },
						{ value: 'hide', label: L.hide },
					],
					__nextHasNoMarginBottom: true,
				} ),
			];
			if ( a.offline === 'message' || a.offline === 'image' ) {
				controls.push( el( TextareaControl, { key: 'm', label: L.message, placeholder: L.defaultMessage, value: a.message, onChange: set( 'message' ), __nextHasNoMarginBottom: true } ) );
			}
			if ( a.offline === 'image' ) {
				controls.push( el( TextControl, { key: 'i', label: L.image, type: 'url', value: a.image, onChange: set( 'image' ), __nextHasNoMarginBottom: true } ) );
			}
			controls.push( el( SelectControl, {
				key: 'a',
				label: L.autoplay,
				value: a.autoplay,
				onChange: set( 'autoplay' ),
				options: [
					{ value: '', label: L.useDefault },
					{ value: '1', label: L.on },
					{ value: '0', label: L.off },
				],
				__nextHasNoMarginBottom: true,
			} ) );

			return el(
				'div',
				useBlockProps( { className: 'restream-live-editor' } ),
				el( InspectorControls, null, el( PanelBody, { title: L.title, initialOpen: true }, controls ) ),
				el(
					'div',
					{
						style: {
							aspectRatio: '16 / 9',
							borderRadius: '12px',
							display: 'flex',
							flexDirection: 'column',
							alignItems: 'center',
							justifyContent: 'center',
							gap: '12px',
							padding: '24px',
							textAlign: 'center',
							color: '#e6edf5',
							background: 'radial-gradient(120% 90% at 50% 120%, rgba(46,230,214,.16), transparent 60%), #070a12',
						},
					},
					el( 'span', { style: { width: 12, height: 12, borderRadius: '50%', background: '#2ee6d6', boxShadow: '0 0 0 6px rgba(46,230,214,.2)' } } ),
					el( 'strong', null, L.title ),
					el( 'span', { style: { opacity: 0.8, maxWidth: '34em' } }, hasStream ? L.placeholder : L.noStream ),
					el( 'code', { style: { opacity: 0.6, fontSize: 12, background: 'transparent', color: 'inherit' } }, a.stream || ( L.hasDefault ? L.defaultStream : '' ) )
				)
			);
		},
		save: function () {
			return null;
		},
	} );
} )( window.wp.blocks, window.wp.element, window.wp.blockEditor, window.wp.components );
