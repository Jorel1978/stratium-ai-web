import React, { useState, useEffect, useRef } from 'react';
import './MobileMenu.css';

const MobileMenu = ({ 
  onSectionSelect, 
  idioma,
  showProduccion,
  showRegistroManual,
  showAuditoria,
  setIsConfigOpen
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const menuRef = useRef(null);

  // Cerrar menú al hacer clic fuera
  useEffect(() => {
    const handleClickOutside = (event) => {
      if (menuRef.current && !menuRef.current.contains(event.target)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const menuItems = [
    {
      id: 'auditoria',
      icon: '📊',
      labelEs: 'Dictamen & KPIs',
      labelEn: 'Audit & KPIs',
      action: () => {
        const element = document.getElementById('dashboard-insights');
        if (element) element.scrollIntoView({ behavior: 'smooth' });
        onSectionSelect?.('auditoria');
      }
    },
    {
      id: 'inventario',
      icon: '📦',
      labelEs: 'Inventario',
      labelEn: 'Inventory',
      action: () => {
        const element = document.getElementById('inventario-section');
        if (element) element.scrollIntoView({ behavior: 'smooth' });
        onSectionSelect?.('inventario');
      }
    },
    {
      id: 'registros',
      icon: '📝',
      labelEs: 'Registros',
      labelEn: 'Records',
      action: () => {
        const element = document.getElementById('registros-section');
        if (element) element.scrollIntoView({ behavior: 'smooth' });
        onSectionSelect?.('registros');
      }
    },
    {
      id: 'configuracion',
      icon: '⚙️',
      labelEs: 'Producción + Registro + Config',
      labelEn: 'Production + Manual + Config',
      action: () => {
        // Scroll a producción
        const prodElement = document.getElementById('produccion-section');
        if (prodElement) prodElement.scrollIntoView({ behavior: 'smooth' });
        
        // Abrir los acordeones si es necesario
        if (typeof setIsConfigOpen === 'function') {
          setIsConfigOpen(true);
        }
        
        onSectionSelect?.('configuracion');
      }
    }
  ];

  const label = idioma === 'es' ? 'Menú' : 'Menu';

  return (
    <>
      {/* Botón flotante principal */}
      <button
        className="mobile-fab-button"
        onClick={() => setIsOpen(!isOpen)}
        aria-label={label}
      >
        <span className="mobile-fab-icon">{isOpen ? '✕' : '☰'}</span>
      </button>

      {/* Menú desplegable */}
      {isOpen && (
        <div className="mobile-menu-overlay" onClick={() => setIsOpen(false)}>
          <div className="mobile-menu-container" ref={menuRef} onClick={(e) => e.stopPropagation()}>
            <div className="mobile-menu-header">
              <h3>{idioma === 'es' ? 'Navegación Rápida' : 'Quick Navigation'}</h3>
            </div>
            <div className="mobile-menu-items">
              {menuItems.map((item) => (
                <button
                  key={item.id}
                  className="mobile-menu-item"
                  onClick={() => {
                    item.action();
                    setIsOpen(false);
                  }}
                >
                  <span className="mobile-menu-item-icon">{item.icon}</span>
                  <span className="mobile-menu-item-label">
                    {idioma === 'es' ? item.labelEs : item.labelEn}
                  </span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </>
  );
};

export default MobileMenu;

